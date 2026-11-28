// Process-wide handles set once at startup (composition server, job queue).
export const runtime = { comp: null, queue: null, ready: false };
