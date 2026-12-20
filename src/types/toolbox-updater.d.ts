declare module '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.css';
declare module '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.js';

export interface ToolboxUpdaterCheckResult {
  status?: string;
  current_version?: string;
  latest_version?: string;
  notes?: string;
  notes_html?: string;
  published_at?: string;
  release_url?: string;
  asset?: string;
  platform?: string;
  arch?: string;
  supported?: boolean;
  checked_at?: string;
  autoCheck?: boolean;
}

export interface ToolboxUpdaterDownloadResult {
  installer_path?: string;
  installerPath?: string;
  size?: number;
  cached?: boolean;
}

export interface ToolboxUpdaterDialogInstance {
  dialog: HTMLDialogElement;
  open: (opts?: { forceCheck?: boolean; skipCheck?: boolean }) => void;
  close: () => boolean;
  check: () => Promise<void>;
  applyExternalState: (raw: Record<string, unknown>) => void;
  getState: () => Record<string, unknown>;
  destroy: () => void;
}

export interface ToolboxUpdaterDialogOptions {
  appName?: string;
  trigger?: HTMLButtonElement | null;
  currentVersion?: string;
  externalMode?: boolean;
  check?: () => Promise<ToolboxUpdaterCheckResult | void>;
  download?: (
    version: string,
    onProgress: (payload: unknown) => void,
  ) => Promise<ToolboxUpdaterDownloadResult | void>;
  cancel?: () => Promise<void>;
  install?: (opts: { version: string; installerPath: string }) => Promise<unknown>;
  openRelease?: (url: string) => Promise<void>;
  revealInstaller?: (installerPath: string) => Promise<void>;
  revealLabel?: string;
  sourceHint?: string;
  installHint?: string;
  autoCheck?: {
    checked?: boolean;
    read?: () => Promise<boolean>;
    label?: string;
    onChange?: (enabled: boolean) => Promise<void>;
  };
}

declare global {
  interface Window {
    ToolboxUpdaterDialog?: {
      create: (options: ToolboxUpdaterDialogOptions) => ToolboxUpdaterDialogInstance;
    };
  }
}
