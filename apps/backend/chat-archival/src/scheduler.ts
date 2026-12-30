export interface ArchivalScheduler {
  stop(): void;
}

/** Start the periodic archival task and return its shutdown disposer. */
export function startArchivalScheduler(
  run: () => void | Promise<void>,
  intervalMs: number,
): ArchivalScheduler {
  const timer = setInterval(() => {
    void run();
  }, intervalMs);

  return {
    stop(): void {
      clearInterval(timer);
    },
  };
}
