// The native host has 8 process slots, including the main view and the task lead.
export const MAX_TASK_WORKERS = 6;

export function taskWorkerLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_TASK_WORKERS ? value : MAX_TASK_WORKERS;
}
