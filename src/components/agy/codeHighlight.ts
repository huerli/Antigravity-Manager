import {
    createHighlighterCoreSync,
    type HighlighterCore,
    type LanguageRegistration,
    type ThemedToken,
} from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import githubDark from 'shiki/themes/github-dark.mjs';
import githubLight from 'shiki/themes/github-light.mjs';

const MAX_HIGHLIGHT_CHARS = 64_000;
const MAX_HIGHLIGHT_LINES = 1_500;
const TOKEN_CACHE_LIMIT = 64;

type LangModule = { default: LanguageRegistration[] };

const LANG_LOADERS: Record<string, () => Promise<LangModule>> = {
    apache: () => import('shiki/langs/apache.mjs'),
    astro: () => import('shiki/langs/astro.mjs'),
    bash: () => import('shiki/langs/bash.mjs'),
    bat: () => import('shiki/langs/bat.mjs'),
    c: () => import('shiki/langs/c.mjs'),
    cmake: () => import('shiki/langs/cmake.mjs'),
    cpp: () => import('shiki/langs/cpp.mjs'),
    csharp: () => import('shiki/langs/csharp.mjs'),
    css: () => import('shiki/langs/css.mjs'),
    csv: () => import('shiki/langs/csv.mjs'),
    dart: () => import('shiki/langs/dart.mjs'),
    diff: () => import('shiki/langs/diff.mjs'),
    docker: () => import('shiki/langs/docker.mjs'),
    dotenv: () => import('shiki/langs/dotenv.mjs'),
    elixir: () => import('shiki/langs/elixir.mjs'),
    go: () => import('shiki/langs/go.mjs'),
    graphql: () => import('shiki/langs/graphql.mjs'),
    hcl: () => import('shiki/langs/hcl.mjs'),
    html: () => import('shiki/langs/html.mjs'),
    ini: () => import('shiki/langs/ini.mjs'),
    java: () => import('shiki/langs/java.mjs'),
    javascript: () => import('shiki/langs/javascript.mjs'),
    json: () => import('shiki/langs/json.mjs'),
    jsonc: () => import('shiki/langs/jsonc.mjs'),
    jsx: () => import('shiki/langs/jsx.mjs'),
    kotlin: () => import('shiki/langs/kotlin.mjs'),
    latex: () => import('shiki/langs/latex.mjs'),
    less: () => import('shiki/langs/less.mjs'),
    log: () => import('shiki/langs/log.mjs'),
    lua: () => import('shiki/langs/lua.mjs'),
    makefile: () => import('shiki/langs/makefile.mjs'),
    markdown: () => import('shiki/langs/markdown.mjs'),
    mdx: () => import('shiki/langs/mdx.mjs'),
    nginx: () => import('shiki/langs/nginx.mjs'),
    nix: () => import('shiki/langs/nix.mjs'),
    perl: () => import('shiki/langs/perl.mjs'),
    php: () => import('shiki/langs/php.mjs'),
    powershell: () => import('shiki/langs/powershell.mjs'),
    prisma: () => import('shiki/langs/prisma.mjs'),
    proto: () => import('shiki/langs/proto.mjs'),
    python: () => import('shiki/langs/python.mjs'),
    r: () => import('shiki/langs/r.mjs'),
    regex: () => import('shiki/langs/regex.mjs'),
    ruby: () => import('shiki/langs/ruby.mjs'),
    rust: () => import('shiki/langs/rust.mjs'),
    scala: () => import('shiki/langs/scala.mjs'),
    scss: () => import('shiki/langs/scss.mjs'),
    shellsession: () => import('shiki/langs/shellsession.mjs'),
    sql: () => import('shiki/langs/sql.mjs'),
    svelte: () => import('shiki/langs/svelte.mjs'),
    swift: () => import('shiki/langs/swift.mjs'),
    terraform: () => import('shiki/langs/terraform.mjs'),
    toml: () => import('shiki/langs/toml.mjs'),
    tsx: () => import('shiki/langs/tsx.mjs'),
    typescript: () => import('shiki/langs/typescript.mjs'),
    vue: () => import('shiki/langs/vue.mjs'),
    xml: () => import('shiki/langs/xml.mjs'),
    yaml: () => import('shiki/langs/yaml.mjs'),
    zig: () => import('shiki/langs/zig.mjs'),
};

const LANG_ALIASES: Record<string, string> = {
    'c#': 'csharp',
    'c++': 'cpp',
    cc: 'cpp',
    cfg: 'ini',
    cjs: 'javascript',
    cmd: 'bat',
    conf: 'ini',
    console: 'shellsession',
    cs: 'csharp',
    cts: 'typescript',
    cxx: 'cpp',
    dockerfile: 'docker',
    dos: 'bat',
    env: 'dotenv',
    ex: 'elixir',
    exs: 'elixir',
    golang: 'go',
    gql: 'graphql',
    h: 'c',
    hh: 'cpp',
    hpp: 'cpp',
    htm: 'html',
    hxx: 'cpp',
    js: 'javascript',
    json5: 'jsonc',
    kt: 'kotlin',
    kts: 'kotlin',
    make: 'makefile',
    md: 'markdown',
    mjs: 'javascript',
    mk: 'makefile',
    mts: 'typescript',
    mysql: 'sql',
    patch: 'diff',
    pl: 'perl',
    plist: 'xml',
    postgres: 'sql',
    postgresql: 'sql',
    properties: 'ini',
    protobuf: 'proto',
    ps1: 'powershell',
    pwsh: 'powershell',
    py: 'python',
    py3: 'python',
    rb: 'ruby',
    regexp: 'regex',
    rs: 'rust',
    sass: 'scss',
    sh: 'bash',
    shell: 'bash',
    shellscript: 'bash',
    sqlite: 'sql',
    svg: 'xml',
    tex: 'latex',
    tf: 'terraform',
    tfvars: 'terraform',
    ts: 'typescript',
    xaml: 'xml',
    yml: 'yaml',
    zsh: 'bash',
};

let highlighter: HighlighterCore | null = null;
const loadedLangs = new Set<string>();
const failedLangs = new Set<string>();
const pendingLoads = new Map<string, Promise<boolean>>();
const tokenCache = new Map<string, ThemedToken[][]>();

function getHighlighter(): HighlighterCore {
    if (!highlighter) {
        highlighter = createHighlighterCoreSync({
            themes: [githubLight, githubDark],
            langs: [],
            // Pure JS regex engine avoids WASM (blocked by strict Tauri CSP) and degrades gracefully.
            engine: createJavaScriptRegexEngine({ forgiving: true }),
        });
    }
    return highlighter;
}

export function resolveLanguage(raw?: string): string | null {
    if (!raw) return null;
    const key = raw.trim().toLowerCase();
    if (!key) return null;
    const canonical = LANG_ALIASES[key] ?? key;
    return Object.prototype.hasOwnProperty.call(LANG_LOADERS, canonical) ? canonical : null;
}

export function canHighlight(lang: string | null, code: string): lang is string {
    if (!lang || !code || failedLangs.has(lang)) return false;
    if (code.length > MAX_HIGHLIGHT_CHARS) return false;
    let lines = 1;
    for (let i = 0; i < code.length; i++) {
        if (code.charCodeAt(i) === 10 && ++lines > MAX_HIGHLIGHT_LINES) return false;
    }
    return true;
}

export function isLanguageLoaded(lang: string): boolean {
    return loadedLangs.has(lang);
}

export function loadLanguage(lang: string): Promise<boolean> {
    if (loadedLangs.has(lang)) return Promise.resolve(true);
    if (failedLangs.has(lang)) return Promise.resolve(false);
    const existing = pendingLoads.get(lang);
    if (existing) return existing;

    const loader = LANG_LOADERS[lang];
    if (!loader) {
        failedLangs.add(lang);
        return Promise.resolve(false);
    }

    const promise = (async () => {
        try {
            const mod = await loader();
            await getHighlighter().loadLanguage(mod.default);
            loadedLangs.add(lang);
            return true;
        } catch {
            failedLangs.add(lang);
            return false;
        } finally {
            pendingLoads.delete(lang);
        }
    })();

    pendingLoads.set(lang, promise);
    return promise;
}

export function highlightCode(lang: string, code: string): ThemedToken[][] | null {
    if (!loadedLangs.has(lang) || !canHighlight(lang, code)) return null;
    const cacheKey = `${lang}\0${code}`;
    const cached = tokenCache.get(cacheKey);
    if (cached) {
        tokenCache.delete(cacheKey);
        tokenCache.set(cacheKey, cached);
        return cached;
    }

    try {
        const result = getHighlighter().codeToTokens(code, {
            lang,
            themes: { light: 'github-light', dark: 'github-dark' },
            defaultColor: false,
        });
        if (tokenCache.size >= TOKEN_CACHE_LIMIT) {
            const oldest = tokenCache.keys().next().value;
            if (oldest !== undefined) tokenCache.delete(oldest);
        }
        tokenCache.set(cacheKey, result.tokens);
        return result.tokens;
    } catch {
        return null;
    }
}
