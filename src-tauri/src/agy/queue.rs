//! One serial owner of the FIFO and its SQLite journal. No locks span AGY I/O.
use super::{db::Store, login_id, worker, Job, Outcome, Progress, Settings, Status, TaskRequest};
use futures::FutureExt;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    panic::AssertUnwindSafe,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::{JoinHandle, JoinSet},
};
use tokio_util::sync::CancellationToken;

struct Call {
    name: String,
    args: Value,
    reply: oneshot::Sender<Result<Value, String>>,
}

pub(super) struct Scheduler(mpsc::Sender<Call>);

impl Scheduler {
    pub async fn call(&self, name: &str, args: Value) -> Result<Value, String> {
        let (reply, response) = oneshot::channel();
        self.0
            .try_send(Call {
                name: name.to_string(),
                args,
                reply,
            })
            .map_err(|_| "AGY scheduler busy or offline")?;
        response.await.map_err(|_| "AGY scheduler stopped")?
    }

    pub fn start(
        store: Store,
        settings: Settings,
        exe: PathBuf,
        owner: String,
        stop: CancellationToken,
    ) -> (Arc<Self>, JoinHandle<Result<(), String>>) {
        let (tx, rx) = mpsc::channel(64);
        let queue = Queue {
            store,
            settings,
            exe,
            owner,
            pending: VecDeque::new(),
            running: HashMap::new(),
            tasks: JoinSet::new(),
        };
        // SQLite and filesystem operations stay off the async reactor. The child
        // processes, transports and timers run on the shared runtime.
        let runtime = tokio::runtime::Handle::current();
        let handle = tokio::task::spawn_blocking(move || runtime.block_on(queue.run(rx, stop)));
        (Arc::new(Self(tx)), handle)
    }
}

struct Active {
    job: Job,
    progress: watch::Receiver<Progress>,
    cancel: CancellationToken,
}

struct Queue {
    store: Store,
    settings: Settings,
    exe: PathBuf,
    owner: String,
    pending: VecDeque<Job>,
    running: HashMap<String, Active>,
    tasks: JoinSet<(String, Result<Outcome, String>)>,
}

pub(super) fn directory(path: &str, root: Option<&Path>) -> Result<String, String> {
    let path = Path::new(path);
    if !path.is_absolute() || !path.is_dir() {
        return Err("Choose an existing absolute workspace directory".into());
    }
    let resolved = path.canonicalize().map_err(super::db::msg)?;
    if resolved.parent().is_none() || root.is_some_and(|base| !resolved.starts_with(base)) {
        return Err("Workspace outside the allowed directory or filesystem root selected".into());
    }
    resolved
        .into_os_string()
        .into_string()
        .map_err(|_| "Workspace must be UTF-8".into())
}

impl Queue {
    async fn run(
        mut self,
        mut rx: mpsc::Receiver<Call>,
        stop: CancellationToken,
    ) -> Result<(), String> {
        let result = self.dispatch(&mut rx, &stop).await;
        stop.cancel();
        rx.close();
        for task in self.running.values() {
            task.cancel.cancel();
        }
        let mut cleanup = Ok(());
        while let Some(mut job) = self.pending.pop_front() {
            job.finish(Status::Cancelled, None);
            if let Err(error) = self.store.save(&job, &self.owner) {
                cleanup = Err(error);
            }
        }
        while let Some(done) = self.tasks.join_next().await {
            if let Ok((id, outcome)) = done {
                if let Err(error) = self.finish(&id, outcome) {
                    cleanup = Err(error);
                }
            }
        }
        result.and(cleanup)
    }

    async fn dispatch(
        &mut self,
        rx: &mut mpsc::Receiver<Call>,
        stop: &CancellationToken,
    ) -> Result<(), String> {
        loop {
            while !stop.is_cancelled() && self.running.len() < self.settings.concurrency {
                let Some(job) = self.pending.pop_front() else {
                    break;
                };
                self.launch(job)?;
            }
            tokio::select! {
                biased;
                _=stop.cancelled()=>return Ok(()),
                Some(done)=self.tasks.join_next(), if !self.tasks.is_empty()=>{
                    let (id,outcome)=done.map_err(|_|"AGY worker aborted")?;
                    let changed=outcome.as_ref().is_err_and(|e|e==super::LOGIN_CHANGED);
                    self.finish(&id,outcome)?;
                    if changed{return Err(super::LOGIN_CHANGED.into());}
                },
                request=rx.recv()=>{
                    let Some(call)=request else {return Ok(())};
                    if !call.reply.is_closed() {
                        let _=call.reply.send(self.call(&call.name,call.args));
                    }
                }
            }
        }
    }

    fn scope(&self, id: &str) -> Result<Job, String> {
        let (job, owner) = self.store.load(id)?;
        if owner != self.owner
            || !Path::new(&job.request.workspace).starts_with(&self.settings.root)
        {
            return Err("Task belongs to another login or workspace".into());
        }
        Ok(job)
    }

    fn call(&mut self, name: &str, args: Value) -> Result<Value, String> {
        let id = args["id"].as_str().unwrap_or_default();
        match name {
            "agy_submit" => {
                let request: TaskRequest = serde_json::from_value(args).map_err(super::db::msg)?;
                self.enqueue(request, None, None)
            }
            "agy_continue" => {
                let job = self.scope(id)?;
                let session = job
                    .session_id
                    .filter(|_| job.status == Status::Succeeded)
                    .ok_or("Only a successful task with an AGY session can be continued")?;
                if self
                    .pending
                    .iter()
                    .chain(self.running.values().map(|r| &r.job))
                    .any(|j| j.session_id.as_deref() == Some(&session))
                {
                    return Err("This AGY conversation is already busy".into());
                }
                let mut request = job.request;
                request.task = args["task"].as_str().ok_or("Missing task")?.to_owned();
                if let Some(timeout) = args.get("timeout_secs") {
                    request.timeout_secs = timeout.as_u64().ok_or("Invalid timeout")?;
                }
                self.enqueue(request, Some(job.id), Some(session))
            }
            "agy_cancel" => {
                let mut job = self.scope(id)?;
                if let Some(active) = self.running.get(id) {
                    active.cancel.cancel();
                } else if let Some(i) = self.pending.iter().position(|j| j.id == id) {
                    job.finish(Status::Cancelled, None);
                    self.store.save(&job, &self.owner)?;
                    self.pending.remove(i);
                } else if job.status != Status::Cancelled {
                    return Err("Task already finished".into());
                }
                Ok(json!({"id":id,"cancel_requested":true,"status":job.status}))
            }
            "agy_status" | "agy_result" => {
                let mut job = self.scope(id)?;
                self.decorate(&mut job, name == "agy_result");
                let mut data = json!({"id":job.id,"status":job.status,"created_at":job.created_at,
                    "started_at":job.started_at,"finished_at":job.finished_at,"error":job.error});
                if name == "agy_result" {
                    data["text"] = Value::String(job.text);
                }
                Ok(data)
            }
            "agy_workers" => {
                let workers: Vec<_> = self
                    .running
                    .values()
                    .map(|r| {
                        let pid = r.progress.borrow().pid;
                        json!({"id":r.job.id,"pid":pid,"rss_bytes":pid.and_then(memory),
                        "started_at":r.job.started_at,"model":r.job.request.model})
                    })
                    .collect();
                Ok(
                    json!({"concurrency":self.settings.concurrency,"running":workers.len(),
                    "queued":self.pending.len(),"workers":workers}),
                )
            }
            "snapshot" => snapshot(&self.store, &args, Some(self)),
            "clear" => Ok(json!({"deleted":self.store.clear()?})),
            _ => Err("Unknown AGY task action".into()),
        }
    }

    fn enqueue(
        &mut self,
        mut request: TaskRequest,
        parent_id: Option<String>,
        session_id: Option<String>,
    ) -> Result<Value, String> {
        if self.pending.len() >= 32 {
            return Err("AGY queue full (32 waiting)".into());
        }
        request.validate(Path::new(&self.settings.root))?;
        let id = uuid::Uuid::new_v4().to_string();
        let job = Job {
            id: id.clone(),
            request,
            parent_id,
            session_id,
            status: Status::Queued,
            created_at: chrono::Utc::now().timestamp_millis(),
            started_at: None,
            finished_at: None,
            pid: None,
            rss_bytes: None,
            text: String::new(),
            error: None,
        };
        self.store.save(&job, &self.owner)?;
        self.pending.push_back(job);
        Ok(json!({"id":id,"status":"queued"}))
    }

    fn launch(&mut self, mut job: Job) -> Result<(), String> {
        job.started_at = Some(chrono::Utc::now().timestamp_millis());
        job.status = Status::Running;
        self.store.save(&job, &self.owner)?;
        let (progress, rx) = watch::channel(Progress::default());
        let cancel = CancellationToken::new();
        let id = job.id.clone();
        let request = job.request.clone();
        let resume = job.session_id.clone();
        self.running.insert(
            id.clone(),
            Active {
                job,
                progress: rx,
                cancel: cancel.clone(),
            },
        );
        let (exe, root, owner) = (
            self.exe.clone(),
            self.settings.root.clone(),
            self.owner.clone(),
        );
        self.tasks.spawn(async move {
            let turn = async {
                let current = tokio::select! {
                    _=cancel.cancelled()=>return Err("cancelled".into()),
                    current=login_id(&exe)=>current.map_err(|_|super::LOGIN_CHANGED.to_owned())?,
                };
                if current != owner {
                    return Err(super::LOGIN_CHANGED.into());
                }
                // Recheck after waiting in the queue, including symlink replacements.
                if directory(&request.workspace, Some(Path::new(&root)))? != request.workspace {
                    return Err("Workspace changed while waiting".into());
                }
                worker::run(&exe, &request, resume.as_deref(), cancel, progress).await
            };
            let outcome = AssertUnwindSafe(turn)
                .catch_unwind()
                .await
                .unwrap_or_else(|_| Err("AGY worker aborted".into()));
            (id, outcome)
        });
        Ok(())
    }

    fn finish(&mut self, id: &str, outcome: Result<Outcome, String>) -> Result<(), String> {
        let Some(active) = self.running.remove(id) else {
            return Ok(());
        };
        let mut job = active.job;
        job.text = active.progress.borrow().text.clone();
        if active.cancel.is_cancelled() {
            job.finish(Status::Cancelled, None);
        } else {
            match outcome {
                Ok(outcome) => {
                    job.text = outcome.text;
                    job.session_id = Some(outcome.session_id);
                    job.finish(Status::Succeeded, None);
                }
                Err(e) if e == "cancelled" => job.finish(Status::Cancelled, None),
                Err(e) if e == "timeout" => job.finish(Status::TimedOut, Some(e)),
                Err(e) => job.finish(Status::Failed, Some(e)),
            }
        }
        self.store.save(&job, &self.owner)
    }

    fn decorate(&self, job: &mut Job, full: bool) {
        if let Some(active) = self.running.get(&job.id) {
            let progress = active.progress.borrow();
            job.pid = progress.pid;
            job.session_id = progress
                .session_id
                .clone()
                .or_else(|| job.session_id.clone());
            if full {
                job.text.clone_from(&progress.text);
            }
            drop(progress);
            job.rss_bytes = job.pid.and_then(memory);
        }
    }
}

fn memory(pid: u32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        crate::modules::memory_stats::parse_proc_status_memory(&status).and_then(|m| m.vm_rss_bytes)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let pid = sysinfo::Pid::from_u32(pid);
        let mut system = sysinfo::System::new();
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&[pid]),
            sysinfo::ProcessRefreshKind::new().with_memory(),
        );
        system.process(pid).map(|p| p.memory())
    }
}

fn snapshot(store: &Store, args: &Value, queue: Option<&Queue>) -> Result<Value, String> {
    let mut jobs = store.list()?;
    let mut selected = args["id"]
        .as_str()
        .filter(|id| jobs.iter().any(|j| j.id == *id))
        .map(|id| {
            store.load(id).map(|(mut job, owner)| {
                if queue.is_none_or(|q| {
                    q.owner != owner
                        || !Path::new(&job.request.workspace).starts_with(&q.settings.root)
                }) {
                    job.session_id = None;
                }
                job
            })
        })
        .transpose()?;
    if let Some(queue) = queue {
        for job in &mut jobs {
            queue.decorate(job, false);
        }
        if let Some(job) = &mut selected {
            queue.decorate(job, true);
        }
    }
    Ok(json!({"jobs":jobs,"selected":selected}))
}

pub(super) fn offline(store: &Store, args: &Value) -> Result<Value, String> {
    snapshot(store, args, None)
}
