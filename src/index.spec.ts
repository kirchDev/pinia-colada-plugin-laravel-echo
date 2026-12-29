import { PiniaColada, useQueryCache } from '@pinia/colada';
import type { UseQueryEntry } from '@pinia/colada';
import type { ConnectionStatus } from 'laravel-echo';
import { createPinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, effectScope, reactive } from 'vue';
import { PiniaColadaLaravelEcho } from './index';
import type {
  EchoChannelLike,
  EchoEventHandler,
  EchoLike,
  EchoSharedChannelLike
} from './index';

/** Echo's own prefixes, keyed by the visibility names `share()` takes. */
const SHARE_PREFIX = {
  public: '',
  private: 'private-',
  encrypted: 'private-encrypted-',
  presence: 'presence-'
} as const;

/**
 * A test double for Echo. The suite must never need a running server, so this
 * is what every test talks to — and the fact that it is a plain object is also
 * the argument for the structural {@link EchoLike} the plugin accepts.
 *
 * By default it has no `share()`, like every Echo before 2.6.5 and like a
 * double a consumer wrote against the earlier interface. `{ share: true }` adds
 * Echo's hold count.
 */
function createEchoDouble(
  options: {
    share?: boolean;
    /** Opening any channel throws, as a transport without support would. */
    failOpen?: boolean;
    /** `listen` throws after attaching the callback for this event. */
    failListen?: string;
  } = {}
) {
  const listeners = new Map<
    string,
    Map<string, Set<(payload: never) => void>>
  >();
  /** Channels Echo was asked to open, by their prefixed name and in order. */
  const opened: string[] = [];
  /** Channels the plugin left, by their prefixed name and in order. */
  const left: string[] = [];
  /** Holds taken through `share()`, as `visibility:name` and in order. */
  const shared: string[] = [];
  /** Holds given back, by their prefixed name and in order. */
  const released: string[] = [];
  const statusListeners = new Set<(status: ConnectionStatus) => void>();
  let status: ConnectionStatus = 'connected';

  /** Channels that are open. Like Echo's connectors, asking again returns the same one. */
  const live = new Map<string, EchoChannelLike>();

  function channelFor(prefixedName: string): EchoChannelLike {
    const existing = live.get(prefixedName);
    if (existing) return existing;
    if (options.failOpen) throw new Error('channel cannot be opened');
    opened.push(prefixedName);
    const events = listeners.get(prefixedName) ?? new Map();
    listeners.set(prefixedName, events);
    const channel: EchoChannelLike = {
      listen(event, callback) {
        const set = events.get(event) ?? new Set();
        events.set(event, set);
        set.add(callback);
        if (event === options.failListen) throw new Error('listen failed');
        return this;
      },
      stopListening(event, callback) {
        if (callback) events.get(event)?.delete(callback);
        else events.delete(event);
        return this;
      }
    };
    live.set(prefixedName, channel);
    return channel;
  }

  const echo: EchoLike = {
    channel: (name) => channelFor(name),
    private: (name) => channelFor(`private-${name}`),
    encryptedPrivate: (name) => channelFor(`private-encrypted-${name}`),
    join: (name) => channelFor(`presence-${name}`),
    leaveChannel(name) {
      left.push(name);
      listeners.delete(name);
      live.delete(name);
    },
    connectionStatus: () => status,
    connector: {
      onConnectionChange(callback) {
        statusListeners.add(callback);
        return () => statusListeners.delete(callback);
      }
    }
  };

  if (options.share) {
    echo.share = (name, visibility = 'public'): EchoSharedChannelLike => {
      const prefixedName = SHARE_PREFIX[visibility] + name;
      // Like Echo 2.6.5: the hold is counted before the channel is opened.
      shared.push(`${visibility}:${name}`);
      const channel = channelFor(prefixedName);
      let done = false;
      return {
        channel,
        // Like Echo's: a second call on the same hold does nothing.
        release() {
          if (done) return false;
          done = true;
          released.push(prefixedName);
          live.delete(prefixedName);
          return true;
        }
      };
    };
  }

  return {
    echo,
    opened,
    left,
    shared,
    released,
    /** How many handlers are registered for an event on a channel. */
    handlerCount: (prefixedName: string, event: string) =>
      listeners.get(prefixedName)?.get(event)?.size ?? 0,
    /** Deliver a broadcast to everything listening for it. */
    emit(prefixedName: string, event: string, payload: unknown) {
      // Snapshot, like a real broadcaster: a handler may stop listening.
      const callbacks = new Set(listeners.get(prefixedName)?.get(event));
      for (const callback of callbacks) callback(payload as never);
    },
    setStatus(next: ConnectionStatus) {
      status = next;
      for (const callback of new Set(statusListeners)) callback(next);
    }
  };
}

type EchoDouble = ReturnType<typeof createEchoDouble>;

/**
 * A Colada cache with the plugin installed the way an app installs it — through
 * `app.use(PiniaColada)`, so the tests exercise the real plugin context rather
 * than a hand-built one.
 */
function createHarness(
  echoOption: EchoLike | (() => EchoLike | null | undefined)
) {
  const app = createApp({});
  const pinia = createPinia();
  app.use(pinia);
  app.use(PiniaColada, {
    plugins: [PiniaColadaLaravelEcho({ echo: echoOption })]
  });
  return { app, queryCache: useQueryCache(pinia) };
}

const noopQuery = async () => 'data';

/**
 * Run something and report the promise rejections nobody handled meanwhile.
 * Node raises them once the microtask queue has drained, so one timer turn
 * after `run` is enough to have seen them.
 */
async function unhandledRejectionsDuring(
  run: () => void | Promise<void>
): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  return seen;
}

describe('PiniaColadaLaravelEcho', () => {
  let double: EchoDouble;
  let queryCache: ReturnType<typeof useQueryCache>;

  beforeEach(() => {
    double = createEchoDouble();
    queryCache = createHarness(() => double.echo).queryCache;
  });

  describe('subscription lifecycle', () => {
    it('subscribes a private channel on extend and leaves it on remove', () => {
      const entry = queryCache.ensure({
        key: ['notifications'],
        query: noopQuery,
        echo: {
          channel: 'App.Models.User.1',
          listen: { '.NotificationBroadcasted': () => {} }
        }
      });

      expect(double.opened).toEqual(['private-App.Models.User.1']);
      expect(
        double.handlerCount(
          'private-App.Models.User.1',
          '.NotificationBroadcasted'
        )
      ).toBe(1);

      queryCache.remove(entry);

      expect(double.left).toEqual(['private-App.Models.User.1']);
      expect(
        double.handlerCount(
          'private-App.Models.User.1',
          '.NotificationBroadcasted'
        )
      ).toBe(0);
    });

    it('resolves a channel getter', () => {
      queryCache.ensure({
        key: ['notifications', 7],
        query: noopQuery,
        echo: { channel: () => `App.Models.User.${7}`, listen: {} }
      });

      expect(double.opened).toEqual(['private-App.Models.User.7']);
    });

    it.each([
      ['public', 'orders'],
      ['private', 'private-orders'],
      ['encryptedPrivate', 'private-encrypted-orders'],
      ['presence', 'presence-orders']
    ] as const)('opens and leaves a %s channel', (visibility, prefixed) => {
      const entry = queryCache.ensure({
        key: ['orders', visibility],
        query: noopQuery,
        echo: { channel: 'orders', visibility, listen: {} }
      });
      queryCache.remove(entry);

      expect(double.opened).toEqual([prefixed]);
      expect(double.left).toEqual([prefixed]);
    });

    it('leaves the channel only once both entries on it are gone', () => {
      const listA = queryCache.ensure({
        key: ['orders', 'list'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
      });
      const listB = queryCache.ensure({
        key: ['orders', 'count'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
      });

      expect(double.opened).toEqual(['private-orders']);
      expect(double.handlerCount('private-orders', '.OrderUpdated')).toBe(2);

      queryCache.remove(listA);

      expect(double.left).toEqual([]);
      expect(double.handlerCount('private-orders', '.OrderUpdated')).toBe(1);

      queryCache.remove(listB);

      expect(double.left).toEqual(['private-orders']);
    });

    it('leaves a query without an echo option alone', () => {
      const entry = queryCache.ensure({
        key: ['plain'],
        query: noopQuery
      });
      queryCache.remove(entry);

      expect(double.opened).toEqual([]);
      expect(double.left).toEqual([]);
    });

    it('does not retry a null Echo getter during SSR', () => {
      const getEcho = vi.fn(() => null);
      const cache = createHarness(getEcho).queryCache;
      const options = {
        key: ['notifications'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
      };
      const entry = cache.ensure(options);
      expect(cache.ensure(options)).toBe(entry);
      expect(getEcho).toHaveBeenCalledOnce();
    });

    it('leaves every channel and stops listening when the cache scope ends', () => {
      queryCache.ensure({
        key: ['orders', 'list'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
      });
      queryCache.ensure({
        key: ['orders', 'count'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
      });
      queryCache.ensure({
        key: ['users'],
        query: noopQuery,
        echo: { channel: 'users', visibility: 'presence', listen: {} }
      });

      queryCache.$dispose();

      // Once per channel, however many entries were on it.
      expect(double.left).toEqual(['private-orders', 'presence-users']);
      expect(double.handlerCount('private-orders', '.OrderUpdated')).toBe(0);
    });
  });

  describe('stale removal', () => {
    it('never retries a failed subscription for an uncached previous entry', () => {
      const config = { failOpen: true };
      const failing = createEchoDouble(config);
      const cache = createHarness(failing.echo).queryCache;
      const options = {
        key: ['orders'],
        query: noopQuery,
        echo: { channel: 'orders', listen: {} }
      };
      expect(() => cache.ensure(options)).toThrow('channel cannot be opened');
      const old = cache.get<string>(options.key)!;
      cache.remove(old);
      config.failOpen = false;

      // Colada 1.4.0 can return the removed previous entry here. Later
      // versions ensure a new entry instead. Only a cached entry may bind.
      const result = cache.ensure(options, old);
      const cached = cache.caches.get(result.keyHash) === result;
      expect(failing.opened).toEqual(cached ? ['private-orders'] : []);
      if (cached) cache.remove(result);
      expect(failing.left).toEqual(failing.opened);
    });

    it('keeps the channel while the cache holds an entry for the key', () => {
      const onEvent = vi.fn();
      const options = {
        key: ['orders'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': onEvent } }
      };
      const old = queryCache.ensure(options);
      queryCache.remove(old);
      const replacement = queryCache.ensure(options);
      expect(double.opened).toEqual(['private-orders', 'private-orders']);

      // A late fetch of the old entry ends in a second `remove` for it. Colada
      // 1.4.9 and later keep the replacement cached, 1.4.0 drops it as well.
      queryCache.remove(old);
      queryCache.remove(old);

      const kept = queryCache.get(['orders']) === replacement;
      double.emit('private-orders', '.OrderUpdated', {});
      expect(onEvent).toHaveBeenCalledTimes(kept ? 1 : 0);
      expect(double.left).toEqual(
        kept ? ['private-orders'] : ['private-orders', 'private-orders']
      );

      if (kept) queryCache.remove(replacement);
      expect(double.left).toEqual(['private-orders', 'private-orders']);
    });
  });

  describe.each([
    ['leaveChannel()', false],
    ['share()', true]
  ] as const)('a channel that fails to set up, with %s', (_path, share) => {
    const brokenListen = {
      '.OrderUpdated': () => {},
      '.Broken': () => {}
    };
    const givenBack = (echoDouble: EchoDouble): string[] =>
      share ? echoDouble.released : echoDouble.left;

    it.each(['open', 'listen'])(
      'retries the same entry exactly once after a failed %s',
      (failure) => {
        const config = {
          share,
          failOpen: failure === 'open',
          failListen: failure === 'listen' ? '.Broken' : ''
        };
        const failing = createEchoDouble(config);
        const cache = createHarness(failing.echo).queryCache;
        const onEvent = vi.fn();
        const options = {
          key: ['orders'],
          query: noopQuery,
          echo: {
            channel: 'orders',
            listen: { '.OrderUpdated': onEvent, '.Broken': () => {} }
          }
        };
        expect(() => cache.ensure(options)).toThrow(
          config.failOpen ? 'channel cannot be opened' : 'listen failed'
        );
        expect(failing.handlerCount('private-orders', '.Broken')).toBe(0);
        const original = cache.get(options.key);
        config.failOpen = false;
        config.failListen = '';
        const retried = cache.ensure(options);
        expect(retried).toBe(original);
        expect(cache.ensure(options, retried)).toBe(retried);
        failing.emit('private-orders', '.OrderUpdated', {});
        expect(onEvent).toHaveBeenCalledOnce();
        cache.remove(retried);
        expect(givenBack(failing)).toEqual(failing.opened);
        expect(failing.handlerCount('private-orders', '.OrderUpdated')).toBe(0);
      }
    );

    it('rolls back listeners and the channel when a later listen() throws', () => {
      const failing = createEchoDouble({ share, failListen: '.Broken' });
      const cache = createHarness(failing.echo).queryCache;

      expect(() =>
        cache.ensure({
          key: ['orders'],
          query: noopQuery,
          echo: { channel: 'orders', listen: brokenListen }
        })
      ).toThrow('listen failed');

      expect(failing.handlerCount('private-orders', '.OrderUpdated')).toBe(0);
      expect(givenBack(failing)).toEqual(['private-orders']);

      // Nothing is left to give back a second time.
      cache.$dispose();
      expect(givenBack(failing)).toEqual(['private-orders']);
    });

    it('rolls back only its own listeners on a channel another query holds', () => {
      const failing = createEchoDouble({ share, failListen: '.Broken' });
      const cache = createHarness(failing.echo).queryCache;
      const onOther = vi.fn();
      const other = cache.ensure({
        key: ['orders', 'list'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': onOther } }
      });

      expect(() =>
        cache.ensure({
          key: ['orders', 'count'],
          query: noopQuery,
          echo: { channel: 'orders', listen: brokenListen }
        })
      ).toThrow('listen failed');

      expect(givenBack(failing)).toEqual([]);
      expect(failing.handlerCount('private-orders', '.OrderUpdated')).toBe(1);
      expect(failing.handlerCount('private-orders', '.Broken')).toBe(0);
      failing.emit('private-orders', '.OrderUpdated', {});
      expect(onOther).toHaveBeenCalledOnce();

      cache.remove(other);
      expect(givenBack(failing)).toEqual(['private-orders']);
    });

    it('takes no hold when the channel cannot be opened', () => {
      const failing = createEchoDouble({ share, failOpen: true });
      const cache = createHarness(failing.echo).queryCache;

      expect(() =>
        cache.ensure({
          key: ['orders'],
          query: noopQuery,
          echo: { channel: 'orders', listen: {} }
        })
      ).toThrow('channel cannot be opened');

      expect(failing.shared).toEqual([]);
      cache.$dispose();
      expect(givenBack(failing)).toEqual([]);
    });
  });

  /**
   * From 2.6.5 on Echo counts holds on a channel itself, and `useEcho()` goes
   * through that count. A plugin that kept calling `leaveChannel` would pull a
   * channel out from under every other holder, so where `share()` exists the
   * plugin becomes one holder among them instead.
   */
  describe('channels held through share()', () => {
    let sharing: EchoDouble;
    let cache: ReturnType<typeof useQueryCache>;

    beforeEach(() => {
      sharing = createEchoDouble({ share: true });
      cache = createHarness(sharing.echo).queryCache;
    });

    it.each([
      ['public', 'public', 'orders'],
      ['private', 'private', 'private-orders'],
      ['encryptedPrivate', 'encrypted', 'private-encrypted-orders'],
      ['presence', 'presence', 'presence-orders']
    ] as const)(
      'holds a %s channel as %s and releases instead of leaving',
      (visibility, shareVisibility, prefixed) => {
        const entry = cache.ensure({
          key: ['orders', visibility],
          query: noopQuery,
          echo: { channel: 'orders', visibility, listen: {} }
        });

        expect(sharing.shared).toEqual([`${shareVisibility}:orders`]);
        expect(sharing.opened).toEqual([prefixed]);

        cache.remove(entry);

        expect(sharing.released).toEqual([prefixed]);
        // Leaving is Echo's call now: it knows about the other holders.
        expect(sharing.left).toEqual([]);
      }
    );

    it('uses private when no visibility is given', () => {
      cache.ensure({
        key: ['orders'],
        query: noopQuery,
        echo: { channel: 'orders', listen: {} }
      });

      expect(sharing.shared).toEqual(['private:orders']);
    });

    it('takes one hold for two entries and gives it back after the second', () => {
      const onList = vi.fn();
      const onCount = vi.fn();
      const list = cache.ensure({
        key: ['orders', 'list'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': onList } }
      });
      const count = cache.ensure({
        key: ['orders', 'count'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': onCount } }
      });

      expect(sharing.shared).toEqual(['private:orders']);

      cache.remove(list);
      expect(sharing.released).toEqual([]);
      sharing.emit('private-orders', '.OrderUpdated', {});
      expect(onList).not.toHaveBeenCalled();
      expect(onCount).toHaveBeenCalledOnce();

      cache.remove(count);
      expect(sharing.released).toEqual(['private-orders']);
    });

    it('takes a new hold when a channel is needed again', () => {
      const options = {
        key: ['orders'],
        query: noopQuery,
        echo: { channel: 'orders', listen: {} }
      };
      cache.remove(cache.ensure(options));
      cache.remove(cache.ensure(options));

      expect(sharing.shared).toEqual(['private:orders', 'private:orders']);
      expect(sharing.released).toEqual(['private-orders', 'private-orders']);
    });

    it('gives every hold back exactly once when the cache scope ends', () => {
      const removed = cache.ensure({
        key: ['gone'],
        query: noopQuery,
        echo: { channel: 'gone', listen: {} }
      });
      cache.ensure({
        key: ['orders', 'list'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
      });
      cache.ensure({
        key: ['orders', 'count'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
      });
      cache.ensure({
        key: ['users'],
        query: noopQuery,
        echo: { channel: 'users', visibility: 'presence', listen: {} }
      });
      cache.remove(removed);

      cache.$dispose();

      expect(sharing.released).toEqual([
        'private-gone',
        'private-orders',
        'presence-users'
      ]);
      expect(sharing.left).toEqual([]);
      expect(sharing.handlerCount('private-orders', '.OrderUpdated')).toBe(0);
    });
  });

  /**
   * A plugin has no business making the library it extends stricter. The
   * `echo` option augments `UseQueryOptions`, so a type parameter reachable
   * from it decides whether a typed entry still fits the plain `UseQueryEntry`
   * that half of the cache's own methods take — which is a thing consumers do
   * constantly, and would have no way to connect back to this package.
   */
  describe('type surface', () => {
    it("leaves a typed entry assignable to the cache's own signatures", () => {
      const entry = queryCache.ensure({ key: ['a'], query: noopQuery });

      queryCache.invalidate(entry);
      queryCache.cancel(entry);
      queryCache.track(entry, null);
      queryCache.remove(entry);

      expect(queryCache.getEntries({ key: ['a'], exact: true })).toEqual([]);
    });
  });

  describe('reactive query keys', () => {
    function twoPages() {
      const filter = reactive({ page: 1 });
      const listener = vi.fn<EchoEventHandler>();
      const ensurePage = (query: () => Promise<string>) =>
        queryCache.ensure({
          key: ['orders', filter],
          query,
          initialData: () => `page ${filter.page}`,
          echo: {
            channel: () => `orders.${filter.page}`,
            listen: { '.Updated': listener }
          }
        });
      const fetchFirst = vi.fn(async () => 'page 1');
      const fetchSecond = vi.fn(async () => 'page 2');
      const first = ensurePage(fetchFirst);
      filter.page = 2;
      const second = ensurePage(fetchSecond);
      queryCache.track(first, effectScope(true));
      queryCache.track(second, effectScope(true));
      return { first, second, listener, fetchFirst, fetchSecond };
    }

    it('keeps event reads, writes and invalidation on the original page', async () => {
      const { first, second, listener, fetchFirst, fetchSecond } = twoPages();
      double.emit('private-orders.1', '.Updated', {});
      const context = listener.mock.calls[0]![1];
      expect(context.entry).toBe(first);
      expect(context.key).toEqual(['orders', { page: 1 }]);
      expect(context.getQueryData()).toBe('page 1');
      context.setQueryData<string>((old) => `${old} updated`);
      expect(first.state.value.data).toBe('page 1 updated');
      expect(second.state.value.data).toBe('page 2');
      await context.invalidate();
      expect(fetchFirst).toHaveBeenCalledOnce();
      expect(fetchSecond).not.toHaveBeenCalled();
    });

    it('refetches each page once on reconnect while both are cached', async () => {
      const { fetchFirst, fetchSecond } = twoPages();
      double.setStatus('disconnected');
      double.setStatus('connected');
      await vi.waitFor(() => {
        expect(fetchFirst).toHaveBeenCalledOnce();
        expect(fetchSecond).toHaveBeenCalledOnce();
      });
    });
  });

  describe('event handlers', () => {
    it('does not let a delayed handler recreate or change a removed entry', async () => {
      const onEvent = vi.fn<EchoEventHandler>();
      const options = {
        key: ['orders'],
        query: vi.fn(noopQuery),
        echo: { channel: 'orders', listen: { '.Updated': onEvent } }
      };
      const original = queryCache.ensure(options);
      double.emit('private-orders', '.Updated', {});
      const context = onEvent.mock.calls[0]![1];
      queryCache.remove(original);
      context.setQueryData('late');
      expect(queryCache.get(options.key)).toBeUndefined();

      const replacement = queryCache.ensure(options);
      queryCache.track(replacement, effectScope(true));
      queryCache.setQueryData(options.key, 'replacement');
      context.setQueryData('late');
      expect(context.getQueryData()).toBeUndefined();
      expect(replacement.state.value.data).toBe('replacement');
      await context.invalidate();
      expect(options.query).not.toHaveBeenCalled();
    });

    it('hands the payload and a working cache handle to the listener', () => {
      queryCache.ensure({
        key: ['notifications'],
        query: async () => [] as Array<{ id: number }>,
        echo: {
          channel: 'orders',
          listen: {
            '.NotificationBroadcasted': (
              payload: { id: number },
              { setQueryData }
            ) => {
              setQueryData<Array<{ id: number }>>((old) => [
                ...(old ?? []),
                payload
              ]);
            }
          }
        }
      });
      queryCache.setQueryData(['notifications'], []);

      double.emit('private-orders', '.NotificationBroadcasted', { id: 1 });
      double.emit('private-orders', '.NotificationBroadcasted', { id: 2 });

      expect(queryCache.getQueryData(['notifications'])).toEqual([
        { id: 1 },
        { id: 2 }
      ]);
    });

    it('names the event and the entry in the context', () => {
      const handler = vi.fn();
      queryCache.ensure({
        key: ['notifications'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': handler } }
      });

      double.emit('private-orders', '.OrderUpdated', { id: 3 });

      expect(handler).toHaveBeenCalledOnce();
      const [payload, context] = handler.mock.calls[0]!;
      expect(payload).toEqual({ id: 3 });
      expect(context.event).toBe('.OrderUpdated');
      expect(context.key).toEqual(['notifications']);
      expect(context.queryCache).toBe(queryCache);
      expect(context.entry.key).toEqual(['notifications']);
      expect(context.getQueryData()).toBeUndefined();
    });

    it('delivers only to the entry that registered the handler', () => {
      const onList = vi.fn();
      const onCount = vi.fn();
      const list = queryCache.ensure({
        key: ['orders', 'list'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': onList } }
      });
      queryCache.ensure({
        key: ['orders', 'count'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': onCount } }
      });

      queryCache.remove(list);
      double.emit('private-orders', '.OrderUpdated', {});

      expect(onList).not.toHaveBeenCalled();
      expect(onCount).toHaveBeenCalledOnce();
    });
  });

  describe('connection awareness', () => {
    /** An entry a component is using, so `invalidateQueries` refetches it. */
    function trackedEntry(
      query: () => Promise<unknown>,
      echo: { channel: string; invalidateOnReconnect?: boolean }
    ): UseQueryEntry<unknown> {
      const entry = queryCache.ensure({
        key: ['orders'],
        query,
        echo: { ...echo, listen: {} }
      });
      queryCache.track(entry, effectScope(true));
      return entry;
    }

    it('invalidates once when the connection comes back', async () => {
      const query = vi.fn(async () => 'data');
      const entry = trackedEntry(query, { channel: 'orders' });
      await queryCache.fetch(entry);
      expect(query).toHaveBeenCalledTimes(1);

      double.setStatus('disconnected');
      double.setStatus('connecting');
      double.setStatus('connected');
      await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));

      // A second turn is a second reconnect, not a repeat of the first.
      double.setStatus('disconnected');
      double.setStatus('connected');
      await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(3));
    });

    it('does not invalidate on the first connection', async () => {
      const query = vi.fn(async () => 'data');
      const entry = trackedEntry(query, { channel: 'orders' });
      await queryCache.fetch(entry);

      // Already connected when the entry was created; re-announcing it is not
      // a reconnect.
      double.setStatus('connected');
      await Promise.resolve();

      expect(query).toHaveBeenCalledTimes(1);
    });

    it('honours invalidateOnReconnect: false', async () => {
      const query = vi.fn(async () => 'data');
      const entry = trackedEntry(query, {
        channel: 'orders',
        invalidateOnReconnect: false
      });
      await queryCache.fetch(entry);

      double.setStatus('disconnected');
      double.setStatus('connected');
      await Promise.resolve();

      expect(query).toHaveBeenCalledTimes(1);
    });

    it('leaves a failed refetch on the entry instead of an unhandled rejection', async () => {
      let offline = false;
      const entry = trackedEntry(
        async () => {
          if (offline) throw new Error('offline');
          return 'data';
        },
        { channel: 'orders' }
      );
      await queryCache.fetch(entry);
      offline = true;

      const unhandled = await unhandledRejectionsDuring(async () => {
        double.setStatus('disconnected');
        double.setStatus('connected');
        await vi.waitFor(() => expect(entry.state.value.status).toBe('error'));
      });

      expect(unhandled).toEqual([]);
      expect(entry.state.value.error).toEqual(new Error('offline'));
      // The data from before the drop is still there to show.
      expect(entry.state.value.data).toBe('data');
    });

    it('swallows a rejecting invalidateQueries, as Colada 1.x has it', async () => {
      // Colada 2 resolves here whatever the refetch did, Colada 1 rejects.
      // Replacing the action makes the 1.x behaviour hold on either, so this
      // guards the peer range's lower half whichever major the suite runs on.
      // Replaced by hand rather than with a spy: a spy observes the promise it
      // returns, which would itself count as handling the rejection.
      const entry = trackedEntry(noopQuery, { channel: 'orders' });
      await queryCache.fetch(entry);
      let calls = 0;
      queryCache.invalidateQueries = () => {
        calls++;
        return Promise.reject(new Error('offline'));
      };

      const unhandled = await unhandledRejectionsDuring(() => {
        double.setStatus('disconnected');
        double.setStatus('connected');
      });

      expect(calls).toBe(1);
      expect(unhandled).toEqual([]);
    });

    it('does not invalidate an entry that was already removed', async () => {
      const query = vi.fn(async () => 'data');
      const entry = queryCache.ensure({
        key: ['orders'],
        query,
        echo: { channel: 'orders', listen: {} }
      });
      const scope = effectScope(true);
      queryCache.track(entry, scope);
      await queryCache.fetch(entry);
      queryCache.untrack(entry, scope);
      queryCache.remove(entry);

      double.setStatus('disconnected');
      double.setStatus('connected');
      await Promise.resolve();

      expect(query).toHaveBeenCalledTimes(1);
    });
  });

  describe('connection-dependent staleness', () => {
    const echoOptions = {
      channel: 'orders',
      listen: {},
      staleTime: Number.POSITIVE_INFINITY
    };

    it('relaxes staleTime while connected and restores it when the connection drops', () => {
      const entry = queryCache.ensure({
        key: ['orders'],
        query: noopQuery,
        staleTime: 5000,
        echo: echoOptions
      });

      expect(entry.options?.staleTime).toBe(Number.POSITIVE_INFINITY);

      double.setStatus('disconnected');
      expect(entry.options?.staleTime).toBe(5000);

      double.setStatus('connected');
      expect(entry.options?.staleTime).toBe(Number.POSITIVE_INFINITY);
    });

    it('re-applies the relaxed staleTime onto the options ensure rebuilds', () => {
      queryCache.ensure({
        key: ['orders'],
        query: noopQuery,
        staleTime: 5000,
        echo: echoOptions
      });
      // A re-render calls `ensure` again, which assigns a fresh options object.
      const entry = queryCache.ensure({
        key: ['orders'],
        query: noopQuery,
        staleTime: 5000,
        echo: echoOptions
      });

      expect(entry.options?.staleTime).toBe(Number.POSITIVE_INFINITY);

      // The query's own value has to survive that round trip, or the fallback
      // on disconnect would restore a value the plugin itself wrote.
      double.setStatus('disconnected');
      expect(entry.options?.staleTime).toBe(5000);
    });

    it('leaves staleTime alone when the option is not set', () => {
      const entry = queryCache.ensure({
        key: ['orders'],
        query: noopQuery,
        staleTime: 5000,
        echo: { channel: 'orders', listen: {} }
      });

      expect(entry.options?.staleTime).toBe(5000);
      double.setStatus('disconnected');
      expect(entry.options?.staleTime).toBe(5000);
    });

    it('falls back to normal refetch behaviour while disconnected', async () => {
      const query = vi.fn(async () => 'data');
      const entry = queryCache.ensure({
        key: ['orders'],
        query,
        staleTime: 0,
        echo: echoOptions
      });
      await queryCache.fetch(entry);

      // Connected, the cache is kept current by events — nothing to refetch.
      await queryCache.refresh(entry);
      expect(query).toHaveBeenCalledTimes(1);

      double.setStatus('disconnected');
      await queryCache.refresh(entry);
      expect(query).toHaveBeenCalledTimes(2);
    });
  });
});
