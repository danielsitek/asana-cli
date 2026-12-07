export type WriteProgressObserver = (
  completed: Record<string, unknown>,
  pending: string,
) => void;
