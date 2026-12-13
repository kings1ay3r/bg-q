/** Why an action was moved to the dead-letter queue. Set by the queue; saved with the action. */
export type Failure = {
    /** What `errorProcessor` returned as `reason` (for example an error code). `"NO_HOOK"` when no hook is registered for the action's type. */
    reason?: unknown;
    /** The error's message. */
    message: string;
    /** When the action was moved to the DLQ (ms since epoch). */
    at: number;
};
export type Action = {
    type: string;
    payload: object;
    /** Present only on actions in the dead-letter queue. */
    failure?: Failure;
};
/**
 * What `errorProcessor` decides for a failed action.
 * - `true` / `{ retry: true }`: transient. The action stays at the head and the queue stops until the next `listen()`.
 * - `false` / `{ retry: false, reason }`: permanent. The action moves to the DLQ, with `reason` saved in its `failure`.
 */
export type ErrorDecision = boolean | {
    retry: boolean;
    reason?: unknown;
};
export type ErrorProcessor = (err: Error, action: Action) => ErrorDecision;
/** Called after an action has been moved to the DLQ and the DLQ saved. Errors it throws, and rejections of a
 *  promise it returns, are ignored. */
export type DeadLetterHandler = (action: Action, failure: Failure) => void | Promise<void>;
export type Persistence = {
    saveQueue: (actions: Action[]) => Promise<void>;
    saveDLQueue: (actions: Action[]) => Promise<void>;
    readQueue: () => Promise<Action[]>;
    readDLQueue: () => Promise<Action[]>;
};
export declare const __PROCESSING__ = "processing";
export declare const __IDLE__ = "idle";
export declare class PatchyInternetQImpl {
    private queue;
    private dlQueue;
    private isListening;
    private queueStatus;
    private readonly hooksRegistry;
    private readonly transformerRegistry;
    private persistence;
    private readonly errorProcessor;
    private readonly onDeadLetter?;
    /** Bumped by clearQueue(), so an action that was running when the queue was cleared is not dequeued or dead-lettered afterwards. */
    private generation;
    private readonly readyPromise;
    private resolveReady;
    private rejectReady;
    private mutex;
    constructor(hooksRegistry: Record<string, (payload: any) => Promise<void>>, transformerRegistry: Record<string, (payload: any) => any>, persistence: Persistence, errorProcessor: ErrorProcessor, onDeadLetter?: DeadLetterHandler);
    enqueue(action: Action): Promise<void>;
    private loadFromPersistence;
    get ready(): Promise<void>;
    /**
     * Starts processing actions in the queue sequentially.
     * If already listening, this is a no-op.
     * Processing stops when the queue is empty or an error is re-thrown
     * (i.e., errorProcessor returns true for a transient/retryable error).
     */
    listen: () => Promise<void>;
    private dequeue;
    private enqueueDLQ;
    get size(): number;
    get dlQueueSize(): number;
    get peek(): Action[];
    get peekDLQ(): Action[];
    get status(): string;
    get isProcessing(): boolean;
    get listening(): boolean;
    /**
     * Empties the main queue and returns what was in it (for example on sign-out).
     * An action running at that moment finishes, but is neither dequeued nor moved to the DLQ afterwards.
     */
    clearQueue(): Promise<Action[]>;
    clearDLQueue(): Promise<Action[]>;
    /**
     * Processes a single action by looking up its hook and applying any transformer.
     *
     * Error handling semantics (via errorProcessor):
     * - `true` / `{ retry: true }`: The error is transient/retryable. The error is re-thrown,
     *                   which stops the listener. The action stays at the head of the
     *                   queue and will be retried on the next listen() call.
     * - `false` / `{ retry: false, reason }`: The error is permanent. The action is moved to
     *                   the DLQ with a `failure` record, `onDeadLetter` is called, and
     *                   processing continues with the next action.
     */
    private process;
    /** Whether clearQueue() committed since `generation` was read. Read under the mutex: clearQueue() holds it until
     *  it has saved or rolled back, so a clear that fails and restores the generation is not mistaken for one. */
    private clearedSince;
    private initialize;
    private run;
}
export interface InitProps {
    hooksRegistry: Record<string, (payload: any) => Promise<void>>;
    transformerRegistry?: Record<string, (payload: any) => any>;
    persistence?: Persistence;
    errorProcessor?: ErrorProcessor;
    /** Called after an action has been moved to the DLQ (for example to tell the user). */
    onDeadLetter?: DeadLetterHandler;
}
export declare const init: ({ hooksRegistry, transformerRegistry, persistence, errorProcessor, onDeadLetter, }: InitProps) => PatchyInternetQImpl;
export declare const getQueue: () => PatchyInternetQImpl | undefined;
/**
 * Resets the singleton queue instance. Intended for testing.
 */
export declare const resetQueue: () => void;
/**
 * Default persistence implementation.
 * WARNING: This is an in-memory/no-op default intended for testing only.
 * Callers must provide a production Persistence implementation for durable queues.
 * Methods saveQueue and saveDLQueue are no-ops.
 * Methods readQueue and readDLQueue return empty arrays.
 */
export declare const defaultPersistence: Persistence;
