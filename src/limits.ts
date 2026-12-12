// Shared execution limits. Tool schemas/descriptions and client enforcement import these values.
export const MAX_RESULT_CHARS = 45_000;
// Above our text budget; MCP images use their separate binary limit.
export const SDK_RESULT_CHARS = 60_000;
export const MAX_RESULT_BYTES = 50 * 1024;
export const MAX_ERROR_RESULT_CHARS = 9_500;
export const MAX_READ_LINES = 2000;
export const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_EDIT_FILE_BYTES = 64 * 1024 * 1024;
// read_file extracts text from PDF, .docx, .xlsx and .pptx files up to this size (other files keep MAX_READ_FILE_BYTES).
export const MAX_DOCUMENT_FILE_BYTES = 40 * 1024 * 1024;
// Limits of that extraction (src/client/documents.ts). The files are untrusted: parsing runs in a worker thread that is
// stopped at the time or memory limit, and every count below is enforced on what is actually read, not on what the
// file declares.
export const DOCUMENT_LIMITS = {
  // The worker is terminated after timeoutMs; after softTimeoutMs it stops starting new pages or parts and returns
  // what it has, with a note.
  timeoutMs: 30_000,
  softTimeoutMs: 20_000,
  // V8 heap of the worker, and how much the whole process may grow (resident memory) while one document is parsed:
  // buffers a PDF inflates are outside the V8 heap, so only the second number stops a decompression bomb inside a PDF.
  heapMb: 768,
  memoryGrowthBytes: 1536 * 1024 * 1024,
  // Extracted text kept (characters); the rest is cut with a truncation line. Longer lines are wrapped so that every
  // line fits one read_file page; one table row is at most rowChars.
  maxTextChars: 2 * 1024 * 1024,
  maxLineChars: 4000,
  rowChars: 12_000,
  // ZIP container of .docx/.xlsx/.pptx: entries in the archive, uncompressed bytes read from one entry and from all
  // entries together, and the largest compression ratio allowed once an entry has produced ratioFloorBytes.
  zipEntries: 10_000,
  zipEntryBytes: 64 * 1024 * 1024,
  zipTotalBytes: 256 * 1024 * 1024,
  zipRatio: 200,
  zipRatioFloorBytes: 1024 * 1024,
  // What is shown at most: rows and columns of one sheet or table, characters of one cell, cells of one workbook,
  // sheets, slides and PDF pages.
  sheetRows: 2000,
  sheetColumns: 50,
  cellChars: 2000,
  workbookCells: 400_000,
  sheets: 200,
  slides: 2000,
  pdfPages: 2000,
} as const;
// The Claude API caps each image at 5MB of base64; raw bytes ×4/3 must stay under it.
export const MAX_IMAGE_BYTES = 3.75 * 1024 * 1024;
// read_file images (2026-12-07): Claude Code on the server shrinks every image to the model's limits before it reaches
// the API (measured with CLI 2.1.322: a 10.5 MB 3200×1100 PNG went out as a 2000×688 JPEG, from a user message and from an
// MCP tool result alike), so read_file is not held to the API's 5 MB base64 cap and nothing is decoded on the user's
// computer. 10 MiB is 13.3 MiB of base64, inside WEBSOCKET_MAX_PAYLOAD_BYTES. (A new client always talks to a new
// server, so there is no negotiation for older servers.)
export const MAX_READ_IMAGE_BYTES = 10 * 1024 * 1024;
// Images pasted or dropped into one user message (issue #21): each one under MAX_IMAGE_BYTES, together at most two
// full-size images. Every later request of the conversation carries them again, and the API refuses requests above
// 32 MB; 7.5 MiB of raw bytes is 10 MiB of base64, which leaves 6 MiB of the WebSocket limit below for text and events.
export const MAX_USER_IMAGES = 4;
export const MAX_USER_IMAGE_TOTAL_BYTES = 2 * MAX_IMAGE_BYTES;
// The desktop composer shrinks larger images to fit the limits above (image-fit.ts); it takes files up to this size.
export const MAX_IMAGE_SOURCE_BYTES = 64 * 1024 * 1024;
export const BINARY_PROBE_BYTES = 8000;
// edit_file accepts at most this many replacements in one call (edits array).
export const MAX_EDITS_PER_CALL = 100;
// Free space kept in reserve before an in-place write: 1% of the volume, clamped to 1–64 MiB.
export const FREE_SPACE_RESERVE = { fraction: 0.01, minBytes: 1024 * 1024, maxBytes: 64 * 1024 * 1024 } as const;

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
export const TERM_GRACE_MS = 3000;
export const SHELL_MAX_LINES = 2000;
export const SHELL_LIVE_MAX_LINES = 200;
export const SHELL_LIVE_MAX_BYTES = 32 * 1024;
export const MAX_DISCARD_BYTES = 16 * 1024 * 1024;
export const DISCARD_WINDOW_MS = 60_000;
export const SUCCESS_LINE_CHARS = 20_000;
export const FAILURE_LINE_CHARS = 2000;
export const EXIT_GRACE_MS = 250;
export const TERM_POLL_MS = 100;
export const ROLLING_BUFFER_BYTES = 1024 * 1024;
export const HEAD_BUFFER_BYTES = 16 * 1024;

export const SEARCH_TIMEOUT_MS = 20_000;
export const MAX_LISTED_FILES = 100_000;
export const MAX_SEARCHED_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SEARCH_RESULTS = 100_000;
export const DEFAULT_GREP_RESULTS = 200;
export const DEFAULT_GLOB_RESULTS = 500;
// Each grep match line is clipped to this many characters, so one minified line cannot crowd out other files.
export const MAX_GREP_LINE_CHARS = 500;
export const WEB_MAX_BYTES = 5 * 1024 * 1024;
export const WEB_TIMEOUT_MS = 20_000;
export const WEB_MAX_REDIRECTS = 5;
export const WEB_DEFAULT_CHARS = 40_000;
export const WEB_MIN_CHARS = 1000;

export const MAX_BACKGROUND_TASKS = 10;
export const MONITOR_DEFAULT_MS = 5 * 60_000;
// 6 hours (was 30 minutes, 2026-11-30): a job that runs for hours had its monitor re-armed every half hour, and each
// round (the time-limit event, the re-arm, the restarted monitor's first reading) was an automatic turn of its own, so
// the limit of 20 automatic turns (now MAX_PEER_TURNS, for messages from other conversations only) ran out while nothing had happened and later events waited hours for the user's next message.
export const MONITOR_MAX_MS = 6 * 60 * 60_000;
export const MONITOR_MIN_MS = 1000;
export const MONITOR_BATCH_MS = 200;
export const TASK_OUTPUT_MAX_LINES = 5000;
// A background task's output file keeps its first HEAD bytes and roughly its last TAIL bytes (between TAIL and
// 2×TAIL); the middle is dropped as the command runs and a note in the file says how much. 10 tasks stay under ~170MB.
export const BACKGROUND_OUTPUT_HEAD_BYTES = 64 * 1024;
export const BACKGROUND_OUTPUT_TAIL_BYTES = 8 * 1024 * 1024;
// task_output and the exit event read only this much of the file's end: more than any result can hold (MAX_RESULT_BYTES).
export const BACKGROUND_READ_BYTES = 128 * 1024;
// Output waiting to be written beyond this pauses the command's pipes until the file catches up.
export const BACKGROUND_WRITE_HIGH_WATER = 1024 * 1024;

// Search worker receives these values explicitly, so the bundled worker has no runtime imports.
export const SEARCH_FILE_LIMITS = { ignoreBytes: 4 * 1024 * 1024, configBytes: 1024 * 1024, indexBytes: 128 * 1024 * 1024 } as const;

export const MONITOR_FLOOD_LINES = 200;
export const MONITOR_FLOOD_WINDOW_MS = 10_000;
// Also a flood: more than this many stdout bytes within the window, newlines or not. 200 lines cut at
// MONITOR_MAX_LINE are ~400K characters, so a monitor past 1 MiB is mostly output nobody would read.
export const MONITOR_FLOOD_BYTES = 1024 * 1024;
// Each reported line, and the unfinished line kept while waiting for its newline, is cut at this many characters.
export const MONITOR_MAX_LINE = 2000;

export const WAKE_MIN_SECONDS = 60;
export const WAKE_MAX_SECONDS = 86_400;

// Background events sent with one user message: the server reads at most this many, each cut to this many
// characters. The client cuts its copy the same way, so a long-running monitor cannot grow one message past the limit.
export const MAX_EVENTS_PER_MESSAGE = 50;
export const MAX_EVENT_TEXT_CHARS = 20_000;
// Largest WebSocket message either end accepts (issue #14). The biggest legitimate message is a tool result
// carrying a read_file image (MAX_READ_IMAGE_BYTES: 13.3 MiB of base64) or a user message with the events above. JSON escaping can expand control
// characters six-fold, so 16 MiB leaves room for both. The ws default (100 MiB) let a local process make the
// server parse a huge message before any token check.
export const WEBSOCKET_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
// Before authentication only a hello (or transcript_info) is expected, and it is a few kilobytes. A larger
// message closes the connection without being parsed.
export const PRE_AUTH_MAX_MESSAGE_BYTES = 64 * 1024;

// Local UI (preview browser and native window capture, 2026-12-07).
// A screenshot's long edge, in pixels: about what the model sees without the server shrinking it again, so the
// coordinates the model reads off the image are the ones preview_input takes.
export const SCREENSHOT_MAX_EDGE = 1568;
// Above this a PNG screenshot is sent as JPEG instead.
export const SCREENSHOT_PNG_MAX_BYTES = 2 * 1024 * 1024;
export const PREVIEW_DEFAULT_SIZE = { width: 1280, height: 800 } as const;
export const PREVIEW_MIN_EDGE = 320;
export const PREVIEW_MAX_EDGE = 2000;
export const PREVIEW_MAX_ACTIONS = 20;
// One wait or key hold, and all the waits and holds of one preview_input call together.
export const PREVIEW_MAX_WAIT_MS = 5000;
export const PREVIEW_INPUT_BUDGET_MS = 15_000;
export const PREVIEW_LOAD_TIMEOUT_MS = 15_000;
export const PREVIEW_EVAL_TIMEOUT_MS = 10_000;
export const PREVIEW_CONSOLE_ENTRIES = 500;
export const PREVIEW_CONSOLE_ENTRY_CHARS = 1000;
export const PREVIEW_SNAPSHOT_ELEMENTS = 200;
// Preview windows open at once, over all conversations.
export const PREVIEW_MAX_WINDOWS = 4;
