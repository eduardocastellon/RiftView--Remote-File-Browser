// Which previewer can show a file, from its MIME type and extension.

import { Platform } from "react-native";

export type PreviewKind =
    | "text" // plain text and source code
    | "table" // CSV / TSV
    | "image"
    | "video"
    | "audio"
    | "document" // PDF, Office, iWork, RTF… (rendered by the system's web view on iOS)
    | "model" // 3D models: OBJ, STL, PLY, glTF/GLB, FBX (three.js, modelViewer.tsx)
    | "none"; // no previewer: offer "Open in another app"

const TEXT = new Set([
    // plain text and docs
    "txt", "text", "md", "markdown", "mdx", "rst", "adoc", "tex", "log", "nfo", "srt", "vtt", "sub",
    // C family
    "c", "h", "cpp", "cc", "cxx", "c++", "hpp", "hh", "hxx", "ino", "m", "mm", "cs",
    // JVM, Apple, systems
    "java", "kt", "kts", "scala", "groovy", "gradle", "swift", "go", "rs", "zig", "nim", "d", "v",
    // scripting
    "py", "pyw", "rb", "php", "pl", "pm", "lua", "r", "jl", "dart", "ex", "exs", "erl", "hrl", "hs",
    "clj", "cljs", "lisp", "el", "scm", "ml", "mli", "fs", "fsx", "vb", "ps1", "psm1",
    // shell and config
    "sh", "bash", "zsh", "fish", "bat", "cmd", "env", "ini", "cfg", "conf", "config", "properties",
    "toml", "yaml", "yml", "json", "jsonc", "json5", "ndjson", "xml", "plist", "lock", "editorconfig",
    "gitignore", "gitattributes", "dockerignore", "npmrc", "nvmrc", "babelrc", "eslintrc", "prettierrc",
    // web
    "html", "htm", "xhtml", "css", "scss", "sass", "less", "js", "mjs", "cjs", "jsx", "ts", "tsx",
    "vue", "svelte", "astro", "graphql", "gql",
    // data, build, misc
    "sql", "proto", "cmake", "mk", "make", "asm", "s", "diff", "patch", "csproj", "sln", "pbxproj",
    "tf", "hcl", "nix", "bib", "ics", "vcf",
]);

/** Extensionless files that are text. */
const TEXT_NAMES = new Set(["makefile", "dockerfile", "license", "readme", "changelog", "authors", "gemfile", "podfile", "procfile", "vagrantfile", "cmakelists.txt"]);

const TABLE = new Set(["csv", "tsv", "tab"]);

const IMAGE = new Set(["png", "jpg", "jpeg", "jpe", "gif", "webp", "heic", "heif", "avif", "bmp", "tif", "tiff", "ico", "svg", "dng"]);

const VIDEO = new Set(["mp4", "m4v", "mov", "qt", "mkv", "webm", "avi", "3gp", "3g2", "mts", "m2ts", "ts", "wmv", "flv", "mpg", "mpeg"]);

const AUDIO = new Set(["mp3", "m4a", "m4b", "aac", "wav", "wave", "aif", "aiff", "aifc", "caf", "flac", "alac", "ogg", "oga", "opus", "wma", "amr", "mid", "midi"]);

const MODEL = new Set(["obj", "stl", "ply", "glb", "gltf", "fbx"]);

const DOCUMENT = new Set([
    "pdf",
    // word processing
    "doc", "docx", "docm", "dot", "dotx", "rtf", "rtfd", "pages", "odt",
    // spreadsheets (CSV/TSV use the table previewer)
    "xls", "xlsx", "xlsm", "xlsb", "xlt", "xltx", "numbers", "ods",
    // presentations
    "ppt", "pptx", "pptm", "pps", "ppsx", "pot", "potx", "key", "odp",
    // other
    "epub", "usdz", "reality",
]);

export const extensionOf = (name: string) => {
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

export function previewKind(name: string, mime?: string): PreviewKind {
    const ext = extensionOf(name);
    // "ts" is TypeScript far more often than MPEG transport stream in a file browser.
    if (ext === "ts" && !mime?.startsWith("video/")) return "text";
    if (TABLE.has(ext)) return "table";
    if (IMAGE.has(ext)) return "image";
    if (VIDEO.has(ext)) return "video";
    if (AUDIO.has(ext)) return "audio";
    if (MODEL.has(ext)) return "model";
    if (DOCUMENT.has(ext)) return "document";
    if (TEXT.has(ext) || TEXT_NAMES.has(name.toLowerCase())) return "text";
    if (mime) {
        if (mime === "text/csv" || mime === "text/tab-separated-values") return "table";
        if (mime.startsWith("text/") || /json|xml|javascript|yaml|toml|x-sh/.test(mime)) return "text";
        if (mime.startsWith("image/")) return "image";
        if (mime.startsWith("video/")) return "video";
        if (mime.startsWith("audio/")) return "audio";
        if (/^model\/(obj|stl|gltf|gltf-binary|ply)$/.test(mime)) return "model";
        if (mime === "application/pdf" || /officedocument|msword|ms-excel|ms-powerpoint|opendocument|rtf|iwork/.test(mime)) return "document";
    }
    return "none";
}

/**
 * Whether this phone can actually show the kind. Documents use iOS's web view,
 * which renders PDF, Office and iWork files; Android's web view can't.
 */
export function canPreviewHere(kind: PreviewKind): boolean {
    if (kind === "none") return false;
    if (kind === "document") return Platform.OS === "ios";
    return true;
}
