import {Mutex} from "async-mutex";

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
export type ErrorDecision = boolean | { retry: boolean; reason?: unknown };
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

class Queue<T> {
	private _items: T[];
	private _offset: number = 0;

	constructor(items: T[]) {
		this._items = items;
	}

	get head(): T | undefined {
		return this._items[this._offset];
	}

	get size(): number {
		return this._items.length - this._offset;
	}

	get items(): T[] {
		return this._items.slice(this._offset);
	}

	public enqueue(item: T): T {
		this._items.push(item);
		return item;
	}

	public dequeue(): T | undefined {
		if (this.size === 0) return undefined;
		const item = this._items[this._offset];
		this._offset++;

		// Optional: periodical cleanup of the array to reclaim memory
		if (this._offset * 2 > this._items.length) {
			this._items = this._items.slice(this._offset);
			this._offset = 0;
		}

		return item;
	}

	public toArray(): T[] {
		return this.items;
	}

	public setItems(items: T[]): void {
		this._items = items;
		this._offset = 0;
	}
}

export const __PROCESSING__ = 'processing';
export const __IDLE__ = 'idle';

const INIT_TIMEOUT_MS = 5000;

export class PatchyInternetQImpl {
	private queue: Queue<Action>;
	private dlQueue: Queue<Action>;
	private isListening = false;
	private queueStatus = __IDLE__;
	private readonly hooksRegistry: Record<string, (payload: object) => Promise<void>>;
	private readonly transformerRegistry: Record<string, (payload: object) => any>;
	private persistence: Persistence;
	private readonly errorProcessor: ErrorProcessor;
	private readonly onDeadLetter?: DeadLetterHandler;
	/** Bumped by clearQueue(), so an action that was running when the queue was cleared is not dequeued or dead-lettered afterwards. */
	private generation = 0;
	private readonly readyPromise: Promise<void>;
	private resolveReady!: () => void;
	private rejectReady!: (err: Error) => void;
	private mutex = new Mutex();

	constructor(
		hooksRegistry: Record<string, (payload: any) => Promise<void>>,
		transformerRegistry: Record<string, (payload: any) => any>,
		persistence: Persistence,
		errorProcessor: ErrorProcessor,
		onDeadLetter?: DeadLetterHandler
	) {
		this.queue = new Queue([]);
		this.dlQueue = new Queue([]);
		this.hooksRegistry = hooksRegistry;
		this.transformerRegistry = transformerRegistry;
		this.persistence = persistence;
		this.errorProcessor = errorProcessor;
		this.onDeadLetter = onDeadLetter;

		// Create the promise and capture both resolver and rejector
		this.readyPromise = new Promise<void>((resolve, reject) => {
			this.resolveReady = resolve;
			this.rejectReady = reject;
		});

		// Start loading persistence data and set ready status
		this.initialize()
			.then(() => this.listen())
			.catch((err) => {
				this.rejectReady(err instanceof Error ? err : new Error(String(err)));
			});
	}

	public async enqueue(action: Action): Promise<void> {
		const releaseLock = await this.mutex.acquire();
		try {
			this.queue.enqueue(action);
			await this.persistence.saveQueue(this.queue.items);
		} finally {
			releaseLock();
		}
		this.listen().catch(() => {});
	}
	
	private async loadFromPersistence(signal?: AbortSignal): Promise<void> {
		const queueData = await this.persistence.readQueue();
		if (signal?.aborted) return;
		this.queue = new Queue(queueData);
		const dlQueueData = await this.persistence.readDLQueue();
		if (signal?.aborted) return;
		this.dlQueue = new Queue(dlQueueData);
	}

	get ready(): Promise<void> {
		return this.readyPromise;
	}

	/**
	 * Starts processing actions in the queue sequentially.
	 * If already listening, this is a no-op.
	 * Processing stops when the queue is empty or an error is re-thrown
	 * (i.e., errorProcessor returns true for a transient/retryable error).
	 */
	public listen = async (): Promise<void> => {
		if (this.isListening) return;
		this.isListening = true;

		try {
			while (this.isListening) {
				const action = this.queue.head;

				if (!action) break;

				try {
					await this.run(action);
				} catch (err) {
					// Error processor signaled transient error (run threw)
					break;
				}
			}
		} finally {
			this.isListening = false;
		}
	};

	private async dequeue(action: Action, generation: number): Promise<void> {
		const releaseLock = await this.mutex.acquire();
		try {
			// The queue was cleared (or changed) while this action ran: don't remove whatever is at the head now.
			if (generation !== this.generation || this.queue.head !== action) return;
			this.queue.dequeue();
			await this.persistence.saveQueue(this.queue.items);
		} finally {
			releaseLock();
		}
	}

	private async enqueueDLQ(action: Action, failure: Failure, generation: number): Promise<void> {
		const dead: Action = {...action, failure};
		const releaseLock = await this.mutex.acquire();
		try {
			// Cleared while running (e.g. the user signed out): the action is gone, so don't keep it as dead either.
			if (generation !== this.generation) return;
			this.dlQueue.enqueue(dead);
			await this.persistence.saveDLQueue(this.dlQueue.items);
		} finally {
			releaseLock();
		}
		// A failing handler, sync or async, must not stop the queue or surface as an unhandled rejection.
		try {
			const result = this.onDeadLetter?.(dead, failure);
			if (result && typeof (result as Promise<void>).then === 'function') {
				(result as Promise<void>).then(undefined, () => {});
			}
		} catch {
			// ignored, as above
		}
	}

	get size(): number {
		return this.queue.size;
	}

	get dlQueueSize(): number {
		return this.dlQueue.size;
	}

	get peek(): Action[] {
		return this.queue.toArray();
	}

	get peekDLQ(): Action[] {
		return this.dlQueue.toArray();
	}
	
	get status(): string {
		return this.queueStatus;
	}
	
	get isProcessing(): boolean {
		return this.queueStatus === __PROCESSING__;
	}
	
	get listening(): boolean {
		return this.isListening;
	}

	/**
	 * Empties the main queue and returns what was in it (for example on sign-out).
	 * An action running at that moment finishes, but is neither dequeued nor moved to the DLQ afterwards.
	 */
	public async clearQueue(): Promise<Action[]> {
		const releaseLock = await this.mutex.acquire();
		const items = this.queue.toArray();
		try {
			this.queue = new Queue([]);
			this.generation++;
			await this.persistence.saveQueue([]);
			return items;
		} catch (err) {
			this.queue = new Queue(items);
			this.generation--;
			throw err;
		} finally {
			releaseLock();
		}
	}

	public async clearDLQueue(): Promise<Action[]> {
		const releaseLock = await this.mutex.acquire();
		const items = this.dlQueue.toArray();
		try {
			this.dlQueue = new Queue([]);
			await this.persistence.saveDLQueue([]);
			return items;
		} catch (err) {
			this.dlQueue = new Queue(items);
			throw err;
		} finally {
			releaseLock();
		}
	}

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
	private async process(action: Action, generation: number): Promise<void> {
		const {type, payload} = action;
		const hook = this.hooksRegistry[type];
		if (!hook) {
			await this.enqueueDLQ(action, {reason: 'NO_HOOK', message: `No hook registered for action type "${type}"`, at: Date.now()}, generation);
			return;
		}
		try {
			const transformedPayload = this.transformerRegistry[type]?.(payload) ?? payload;
			await hook(transformedPayload);
		} catch (err) {
			const decision = this.errorProcessor(err as Error, action);
			const retry = typeof decision === 'boolean' ? decision : decision.retry;
			if (retry) {
				// Stopping keeps a failed head in place for the next listen(). If the queue was cleared while this
				// action ran, it is no longer queued: drop it and let the listener carry on with what came after.
				if (await this.clearedSince(generation)) return;
				throw err;
			}
			const reason = typeof decision === 'boolean' ? undefined : decision.reason;
			const message = err instanceof Error ? err.message : String(err);
			await this.enqueueDLQ(action, {...(reason === undefined ? {} : {reason}), message, at: Date.now()}, generation);
		}
	}

	/** Whether clearQueue() committed since `generation` was read. Read under the mutex: clearQueue() holds it until
	 *  it has saved or rolled back, so a clear that fails and restores the generation is not mistaken for one. */
	private async clearedSince(generation: number): Promise<boolean> {
		const releaseLock = await this.mutex.acquire();
		try {
			return generation !== this.generation;
		} finally {
			releaseLock();
		}
	}

	private async initialize(): Promise<void> {
		const releaseLock = await this.mutex.acquire();
		const controller = new AbortController();
		try {
			let timeoutId: NodeJS.Timeout | undefined;
			await Promise.race([
				this.loadFromPersistence(controller.signal),
				new Promise<never>((_, reject) => {
					timeoutId = setTimeout(
						() => reject(new Error('Initialization timed out: persistence load took too long')),
						INIT_TIMEOUT_MS
					);
				})
			]);
			if (timeoutId) clearTimeout(timeoutId);
		} catch (err) {
			controller.abort();
			throw err;
		} finally {
			releaseLock();
		}
		this.resolveReady();
	}

	private async run(action: Action): Promise<void> {
		if (this.queueStatus === __PROCESSING__) return;
		this.queueStatus = __PROCESSING__;

		const generation = this.generation;
		try {
			await this.process(action, generation);
			await this.dequeue(action, generation);
		} finally {
			this.queueStatus = __IDLE__;
		}
	}
}

// Queue instance is kept in the module scope to be shared across different parts of the app
let queueInstance: PatchyInternetQImpl | undefined;

export interface InitProps {
	hooksRegistry: Record<string, (payload: any) => Promise<void>>;
	transformerRegistry?: Record<string, (payload: any) => any>;
	persistence?: Persistence;
	errorProcessor?: ErrorProcessor;
	/** Called after an action has been moved to the DLQ (for example to tell the user). */
	onDeadLetter?: DeadLetterHandler;
}

export const init = (
	{
		hooksRegistry,
		transformerRegistry,
		persistence,
		errorProcessor,
		onDeadLetter,
	}: InitProps
): PatchyInternetQImpl => {
	if (queueInstance) return queueInstance;

	queueInstance = new PatchyInternetQImpl(
		hooksRegistry,
		transformerRegistry ?? {},
		persistence ?? defaultPersistence,
		errorProcessor ?? defaultErrorProcessor,
		onDeadLetter
	);

	return queueInstance;
};

export const getQueue = (): PatchyInternetQImpl | undefined => queueInstance;

/**
 * Resets the singleton queue instance. Intended for testing.
 */
export const resetQueue = (): void => {
	queueInstance = undefined;
};

/**
 * Default persistence implementation.
 * WARNING: This is an in-memory/no-op default intended for testing only.
 * Callers must provide a production Persistence implementation for durable queues.
 * Methods saveQueue and saveDLQueue are no-ops.
 * Methods readQueue and readDLQueue return empty arrays.
 */
export const defaultPersistence: Persistence = {
	saveQueue: async (_actions: Action[]): Promise<void> => {},
	saveDLQueue: async (_actions: Action[]): Promise<void> => {},
	readQueue: async (): Promise<Action[]> => [],
	readDLQueue: async (): Promise<Action[]> => [],
};

/**
 * Default error processor: returns true to signal a transient/retryable error,
 * which pauses queue processing until the next listen() call.
 * Return false from your custom errorProcessor to move the action to the dead-letter queue.
 */
const defaultErrorProcessor = (_err: Error, _action: Action): boolean => true;