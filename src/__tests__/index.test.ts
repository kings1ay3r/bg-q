import {Action, defaultPersistence, Failure, getQueue, init, PatchyInternetQImpl, Persistence, resetQueue,} from '../index';

// Helper: create a mock persistence layer that stores in-memory
function createMockPersistence(): Persistence & {
	queueStore: Action[];
	dlQueueStore: Action[];
} {
	const store = {
		queueStore: [] as Action[],
		dlQueueStore: [] as Action[],
		saveQueue: jest.fn(async (actions: Action[]) => {
			store.queueStore = [...actions];
		}),
		saveDLQueue: jest.fn(async (actions: Action[]) => {
			store.dlQueueStore = [...actions];
		}),
		readQueue: async () => [...store.queueStore],
		readDLQueue: async () => [...store.dlQueueStore],
	};
	return store as any;
}

describe('PatchyInternetQImpl', () => {
	afterEach(() => {
		resetQueue();
	});

	describe('init / getQueue', () => {
		it('should initialize and return a queue instance', () => {
			const queue = init({hooksRegistry: {}});

			expect(queue).toBeInstanceOf(PatchyInternetQImpl);
			expect(getQueue()).toBe(queue);
		});
		
		it('should expose status and listening state', () => {
			const queue = init({hooksRegistry: {}});
			expect(queue.status).toBeDefined();
			expect(queue.isProcessing).toBe(false);
			expect(queue.listening).toBeDefined();
		});
		
		it('should return the same instance on repeated init calls', () => {
			const q1 = init({hooksRegistry: {}});
			const q2 = init({hooksRegistry: {}});

			expect(q1).toBe(q2);
		});

		it('should return undefined from getQueue before init', () => {
			expect(getQueue()).toBeUndefined();
		});
	});

	describe('enqueue and processing', () => {
		it('should process actions in order via hooks', async () => {
			const processed: string[] = [];
			const hooksRegistry = {
				TEST: async (payload: any) => {
					processed.push(payload.name);
				},
			};
			
			const queue = init({hooksRegistry});

			await queue.enqueue({type: 'TEST', payload: {name: 'first'}});
			// Wait for listen to process
			await new Promise((r) => setTimeout(r, 100));

			await queue.enqueue({type: 'TEST', payload: {name: 'second'}});
			await new Promise((r) => setTimeout(r, 100));

			expect(processed).toEqual(['first', 'second']);
			expect(queue.size).toBe(0);
		});

		it('should apply transformers before processing', async () => {
			let receivedPayload: any;
			const hooksRegistry = {
				TRANSFORM_TEST: async (payload: any) => {
					receivedPayload = payload;
				},
			};
			const transformerRegistry = {
				TRANSFORM_TEST: (payload: any) => ({
					...payload,
					transformed: true,
				}),
			};
			
			const queue = init({hooksRegistry, transformerRegistry});
			await queue.enqueue({
				type: 'TRANSFORM_TEST',
				payload: {original: true},
			});
			await new Promise((r) => setTimeout(r, 100));

			expect(receivedPayload).toEqual({original: true, transformed: true});
		});
	});

	describe('error handling and DLQ', () => {
		it('should move actions to DLQ when errorProcessor returns false', async () => {
			const hooksRegistry = {
				FAIL: async (_payload: any) => {
					throw new Error('deliberate failure');
				},
			};
			const errorProcessor = (_err: Error, _action: Action) => false;
			const persistence = createMockPersistence();
			
			const queue = init({
				hooksRegistry,
				persistence,
				errorProcessor,
			});

			await queue.enqueue({type: 'FAIL', payload: {x: 1}});
			await new Promise((r) => setTimeout(r, 100));

			expect(queue.size).toBe(0);
			expect(queue.dlQueueSize).toBe(1);
			expect(queue.peekDLQ[0].type).toBe('FAIL');
		});

		it('should stop processing when errorProcessor returns true (retry semantics)', async () => {
			let callCount = 0;
			const hooksRegistry = {
				RETRY_TEST: async (_payload: any) => {
					callCount++;
					throw new Error('transient failure');
				},
			};
			const errorProcessor = (_err: Error, _action: Action) => true;
			const persistence = createMockPersistence();
			
			const queue = init({
				hooksRegistry,
				persistence,
				errorProcessor,
			});

			await queue.enqueue({type: 'RETRY_TEST', payload: {}});
			await new Promise((r) => setTimeout(r, 100));

			// Action stays at the head for retry — first attempt + listen auto-start
			expect(callCount).toBe(1);
			expect(queue.size).toBe(1);
			expect(queue.dlQueueSize).toBe(0);

			// Call listen again to retry
			await queue.listen();
			expect(callCount).toBe(2);
			expect(queue.size).toBe(1); // still there, retryable
		});
		
		it('should move actions with missing hooks to DLQ without calling errorProcessor', async () => {
			const errorProcessor = jest.fn(
				(_err: Error, _action: Action) => false
			);
			const persistence = createMockPersistence();
			
			const queue = init({
				hooksRegistry: {},
				persistence,
				errorProcessor,
			});

			await queue.enqueue({type: 'UNKNOWN', payload: {}});
			await new Promise((r) => setTimeout(r, 100));
			
			expect(errorProcessor).not.toHaveBeenCalled();
			expect(queue.dlQueueSize).toBe(1);
		});
	});

	describe('clearDLQueue', () => {
		it('should clear the DLQ and return its items', async () => {
			const hooksRegistry = {
				FAIL: async () => {
					throw new Error('fail');
				},
			};
			const errorProcessor = () => false;
			const persistence = createMockPersistence();
			
			const queue = init({
				hooksRegistry,
				persistence,
				errorProcessor,
			});

			await queue.enqueue({type: 'FAIL', payload: {a: 1}});
			await queue.enqueue({type: 'FAIL', payload: {b: 2}});
			await new Promise((r) => setTimeout(r, 200));

			expect(queue.dlQueueSize).toBe(2);

			const cleared = await queue.clearDLQueue();
			expect(cleared).toHaveLength(2);
			expect(queue.dlQueueSize).toBe(0);
			expect(persistence.dlQueueStore).toEqual([]);
		});
	});

	describe('persistence', () => {
		it('should save queue state on enqueue', async () => {
			const persistence = createMockPersistence();
			const queue = init({
				hooksRegistry: {},
				errorProcessor: () => false,
				persistence,
			});

			const initialSaveCalls = (persistence.saveQueue as jest.Mock).mock.calls.length;
			await queue.enqueue({type: 'A', payload: {}});

			// Verification: enqueue calls saveQueue
			expect((persistence.saveQueue as jest.Mock).mock.calls.length).toBeGreaterThan(initialSaveCalls);
			expect(persistence.queueStore).toContainEqual({type: 'A', payload: {}});
		});

		it('should load queue from persistence on init', async () => {
			const persistence = createMockPersistence();
			const processed: string[] = [];

			// Pre-populate persistence
			persistence.queueStore = [
				{type: 'PRELOADED', payload: {name: 'preloaded1'}},
			];

			const hooksRegistry = {
				PRELOADED: async (payload: any) => {
					processed.push(payload.name);
				},
			};
			
			const queue = init({hooksRegistry, persistence});
			await new Promise((r) => setTimeout(r, 100));

			expect(processed).toEqual(['preloaded1']);
			expect(queue.size).toBe(0);
		});
	});

	describe('peek', () => {
		it('should return a copy of the queue items', async () => {
			const hooksRegistry = {
				SLOW: async () => {
					await new Promise((r) => setTimeout(r, 500));
				},
			};
			const queue = init({hooksRegistry});

			await queue.enqueue({type: 'SLOW', payload: {seq: 1}});
			await queue.enqueue({type: 'SLOW', payload: {seq: 2}});

			const peeked = queue.peek;
			expect(peeked.length).toBeGreaterThanOrEqual(1);

			// Mutating the returned array should not affect the queue
			peeked.pop();
			expect(queue.peek.length).toBeGreaterThanOrEqual(1);
		});
	});

	describe('advanced features and fixes', () => {
		it('should NOT rollback memory state if persistence fails after successful hook (Optimistic Dequeue)', async () => {
			const persistence = createMockPersistence();
			const originalSaveQueue = persistence.saveQueue;
			let failSave = false;

			const processed: string[] = [];
			const hooksRegistry = {
				FIX: async (payload: any) => {
					processed.push(payload.name);
				},
			};

			// Create a FRESH instance to avoid singleton pollution
			const queue = new PatchyInternetQImpl(
				hooksRegistry,
				{},
				persistence,
				() => true // always retry
			);
			await queue.ready;

			// Wait for initial listen to finish (queue empty)
			await new Promise((r) => setTimeout(r, 150));

			await queue.enqueue({type: 'FIX', payload: {name: 'item1'}});

			// Wait for item1 to be processed
			await new Promise((r) => setTimeout(r, 150));
			expect(processed).toEqual(['item1']);
			expect(queue.size).toBe(0);
			
			persistence.saveQueue = jest.fn(async (actions: Action[]) => {
				if (failSave && actions.length < persistence.queueStore.length) {
					throw new Error('Persistence failure during dequeue');
				}
				return originalSaveQueue(actions);
			}) as any;

			// Enqueue second item. listen() will fire.
			failSave = true;
			await queue.enqueue({type: 'FIX', payload: {name: 'item2'}});

			// Wait for potential processing and failure
			await new Promise((r) => setTimeout(r, 150));
			
			// Optimistic Dequeue: item is removed from memory even if persistence fails
			expect(queue.size).toBe(0);
			expect(queue.peek.length).toBe(0);
		});

		it('should maintain internal offset and clean up periodically', async () => {
			// Test internal cleanup logic by constructing PatchyInternetQImpl directly
			const queue = new PatchyInternetQImpl({}, {}, defaultPersistence, () => true);
			await queue.ready;
			
			// Stop auto-processing to test raw size by setting isListening to true
			(queue as any).isListening = true;

			// Enqueue 10 items
			for (let i = 0; i < 10; i++) {
				await queue.enqueue({type: 'NOOP', payload: {i}});
			}

			expect(queue.size).toBe(10);
			// Accessing private _items and _offset for verification
			expect((queue as any).queue._items.length).toBe(10);
			expect((queue as any).queue._offset).toBe(0);
			
			// Manually dequeue items to trigger cleanup
			// Cleanup happens when _offset * 2 > _items.length
			for (let i = 0; i < 6; i++) {
				(queue as any).queue.dequeue();
			}
			
			// After 6 dequeues, _offset is 6, length is 10. 6*2 > 10 is true.
			// Cleanup should have occurred, resetting _offset to 0 and slicing _items.
			expect((queue as any).queue._offset).toBe(0);
			expect((queue as any).queue._items.length).toBe(4);
			expect(queue.size).toBe(4);
		});
		
		it('should correctly handle queue operations using public API', async () => {
			const hooksRegistry = {
				NOOP: async () => {}
			};
			const queue = init({hooksRegistry});

			for (let i = 0; i < 10; i++) {
				await queue.enqueue({type: 'NOOP', payload: {i}});
			}

			// Wait for all to be processed
			await new Promise((r) => setTimeout(r, 500));
			expect(queue.size).toBe(0);

			// Enqueue one more
			await queue.enqueue({type: 'NOOP', payload: {i: 10}});
			// Small delay for processing
			await new Promise((r) => setTimeout(r, 100));
			
			expect(queue.size).toBe(0);
			// We can't easily check for CORRECTNESS of processing without more hooks,
			// but this verifies the public flow works after a "fill and empty" cycle.
		});
	});

	describe('failure reasons and onDeadLetter', () => {
		const tick = () => new Promise((r) => setTimeout(r, 50));

		it('should save the reason returned by errorProcessor on the dead action', async () => {
			const persistence = createMockPersistence();
			const queue = init({
				hooksRegistry: {SEND: async () => { throw new Error('links not allowed'); }},
				persistence,
				errorProcessor: () => ({retry: false, reason: 'chat.noLinks'}),
			});

			await queue.enqueue({type: 'SEND', payload: {body: 'x'}});
			await tick();

			expect(queue.size).toBe(0);
			const [dead] = queue.peekDLQ;
			expect(dead.payload).toEqual({body: 'x'});
			expect(dead.failure).toMatchObject({reason: 'chat.noLinks', message: 'links not allowed'});
			expect(typeof dead.failure!.at).toBe('number');
			// The failure is saved with the action, so it survives a restart.
			expect(persistence.dlQueueStore[0].failure).toMatchObject({reason: 'chat.noLinks'});
		});

		it('should keep the action at the head when errorProcessor returns { retry: true }', async () => {
			const queue = init({
				hooksRegistry: {SEND: async () => { throw new Error('offline'); }},
				persistence: createMockPersistence(),
				errorProcessor: () => ({retry: true}),
			});

			await queue.enqueue({type: 'SEND', payload: {}});
			await tick();

			expect(queue.size).toBe(1);
			expect(queue.dlQueueSize).toBe(0);
		});

		it('should record a failure without a reason when errorProcessor returns false', async () => {
			const queue = init({
				hooksRegistry: {SEND: async () => { throw new Error('nope'); }},
				persistence: createMockPersistence(),
				errorProcessor: () => false,
			});

			await queue.enqueue({type: 'SEND', payload: {}});
			await tick();

			expect(queue.peekDLQ[0].failure).toEqual({message: 'nope', at: expect.any(Number)});
		});

		it('should call onDeadLetter after the DLQ is saved', async () => {
			const persistence = createMockPersistence();
			const seen: Array<{saved: number; action: Action; failure: Failure}> = [];
			const queue = init({
				hooksRegistry: {SEND: async () => { throw new Error('refused'); }},
				persistence,
				errorProcessor: () => ({retry: false, reason: 'FORBIDDEN'}),
				// Only record here: the queue catches what the handler throws, so an expect() inside would be swallowed.
				onDeadLetter: (action, failure) => { seen.push({saved: persistence.dlQueueStore.length, action, failure}); },
			});

			await queue.enqueue({type: 'SEND', payload: {}});
			await tick();

			expect(seen).toHaveLength(1);
			expect(seen[0].saved).toBe(1);
			expect(seen[0].failure.reason).toBe('FORBIDDEN');
			expect(seen[0].action.failure).toBe(seen[0].failure);
		});

		it('should ignore a rejected promise from an async onDeadLetter', async () => {
			const unhandled = jest.fn();
			process.on('unhandledRejection', unhandled);
			try {
				const processed: string[] = [];
				const queue = init({
					hooksRegistry: {
						FAIL: async () => { throw new Error('refused'); },
						OK: async (p: any) => { processed.push(p.name); },
					},
					persistence: createMockPersistence(),
					errorProcessor: () => false,
					onDeadLetter: async () => { throw new Error('async handler broke'); },
				});

				await queue.enqueue({type: 'FAIL', payload: {}});
				await queue.enqueue({type: 'OK', payload: {name: 'after'}});
				await tick();

				expect(processed).toEqual(['after']);
				expect(unhandled).not.toHaveBeenCalled();
			} finally {
				process.off('unhandledRejection', unhandled);
			}
		});

		it('should report a missing hook as NO_HOOK', async () => {
			const onDeadLetter = jest.fn();
			const queue = init({hooksRegistry: {}, persistence: createMockPersistence(), onDeadLetter});

			await queue.enqueue({type: 'UNKNOWN', payload: {}});
			await tick();

			expect(queue.peekDLQ[0].failure!.reason).toBe('NO_HOOK');
			expect(onDeadLetter).toHaveBeenCalledTimes(1);
		});

		it('should keep processing when onDeadLetter throws', async () => {
			const processed: string[] = [];
			const queue = init({
				hooksRegistry: {
					FAIL: async () => { throw new Error('refused'); },
					OK: async (p: any) => { processed.push(p.name); },
				},
				persistence: createMockPersistence(),
				errorProcessor: () => false,
				onDeadLetter: () => { throw new Error('handler broke'); },
			});

			await queue.enqueue({type: 'FAIL', payload: {}});
			await queue.enqueue({type: 'OK', payload: {name: 'after'}});
			await tick();

			expect(queue.dlQueueSize).toBe(1);
			expect(processed).toEqual(['after']);
		});
	});

	describe('clearQueue', () => {
		const tick = () => new Promise((r) => setTimeout(r, 50));

		it('should empty the queue, save it and return what was in it', async () => {
			const persistence = createMockPersistence();
			const queue = init({
				hooksRegistry: {WAIT: async () => { throw new Error('offline'); }},
				persistence,
				errorProcessor: () => true,
			});

			await queue.enqueue({type: 'WAIT', payload: {n: 1}});
			await queue.enqueue({type: 'WAIT', payload: {n: 2}});
			await tick();
			expect(queue.size).toBe(2);

			const cleared = await queue.clearQueue();

			expect(cleared.map((a) => a.payload)).toEqual([{n: 1}, {n: 2}]);
			expect(queue.size).toBe(0);
			expect(persistence.queueStore).toEqual([]);
		});

		it('should not remove a newer action when the running one finishes after a clear', async () => {
			let release!: () => void;
			const processed: string[] = [];
			const queue = init({
				hooksRegistry: {
					SLOW: () => new Promise<void>((r) => { release = r; }),
					OK: async (p: any) => { processed.push(p.name); },
				},
				persistence: createMockPersistence(),
			});

			await queue.enqueue({type: 'SLOW', payload: {}});
			await tick(); // SLOW is now running
			await queue.clearQueue();
			await queue.enqueue({type: 'OK', payload: {name: 'new'}});

			release();
			await tick();
			await queue.listen();

			expect(processed).toEqual(['new']);
			expect(queue.size).toBe(0);
		});

		it('should carry on with newer actions when a cleared action fails with a retry decision', async () => {
			let fail!: (e: Error) => void;
			const processed: string[] = [];
			const queue = init({
				hooksRegistry: {
					SLOW: () => new Promise<void>((_, rej) => { fail = rej; }),
					OK: async (p: any) => { processed.push(p.name); },
				},
				persistence: createMockPersistence(),
				errorProcessor: () => true, // transient
			});

			await queue.enqueue({type: 'SLOW', payload: {}});
			await tick(); // SLOW is running
			await queue.clearQueue();
			await queue.enqueue({type: 'OK', payload: {name: 'new'}});

			fail(new Error('offline'));
			await tick();

			// No listen() call needed: the cleared action was dropped and the listener moved on.
			expect(processed).toEqual(['new']);
			expect(queue.size).toBe(0);
		});

		it('should keep a retryable action at the head when the clear failed and rolled back', async () => {
			let fail!: (e: Error) => void;
			const persistence = createMockPersistence();
			const queue = init({
				hooksRegistry: {SLOW: () => new Promise<void>((_, rej) => { fail = rej; })},
				persistence,
				errorProcessor: () => true,
			});

			await queue.enqueue({type: 'SLOW', payload: {n: 1}});
			await tick();
			const save = persistence.saveQueue;
			persistence.saveQueue = jest.fn(async () => { throw new Error('disk full'); }) as any;
			await expect(queue.clearQueue()).rejects.toThrow('disk full');
			persistence.saveQueue = save;

			fail(new Error('offline'));
			await tick();

			expect(queue.size).toBe(1);
			expect(queue.peek[0].payload).toEqual({n: 1});
			expect(queue.listening).toBe(false);
		});

		it('should not dead-letter an action that fails after a clear', async () => {
			let fail!: (e: Error) => void;
			const onDeadLetter = jest.fn();
			const queue = init({
				hooksRegistry: {SLOW: () => new Promise<void>((_, rej) => { fail = rej; })},
				persistence: createMockPersistence(),
				errorProcessor: () => false,
				onDeadLetter,
			});

			await queue.enqueue({type: 'SLOW', payload: {}});
			await tick();
			await queue.clearQueue();

			fail(new Error('refused'));
			await tick();

			expect(queue.dlQueueSize).toBe(0);
			expect(onDeadLetter).not.toHaveBeenCalled();
		});
	});
});
