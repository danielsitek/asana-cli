export type WriteRecovery = Readonly<{
  hint?: string;
  pendingWrite?: false;
  target?: Readonly<Record<string, unknown>>;
}>;

export type WriteProgressObserver = (
  completed: Readonly<Record<string, unknown>>,
  pending: string,
  recovery?: WriteRecovery,
) => void;
