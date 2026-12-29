import { PiniaColada, useQueryCache } from '@pinia/colada';
import Echo from 'laravel-echo';
import type { Broadcaster } from 'laravel-echo';
import { createPinia } from 'pinia';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createApp, effectScope, reactive } from 'vue';
import { PiniaColadaLaravelEcho } from './index';
import type { EchoLike } from './index';

/**
 * The contract with the real `laravel-echo`.
 *
 * `index.spec.ts` talks to a double written against {@link EchoLike}, which
 * proves the plugin against this package's own idea of Echo. This file runs the
 * real client instead, with only the transport underneath it faked, so a
 * disagreement between that idea and the library fails here rather than in an
 * application. Still no server: Echo accepts a ready-made Pusher client, and
 * the one below is a plain object.
 */

type Listener = (payload?: unknown) => void;

/** The parts of a `pusher-js` client Echo's Pusher connector touches. */
function createPusherFake() {
  const connectionListeners = new Map<string, Set<Listener>>();
  const channels = new Map<string, Map<string, Set<Listener>>>();
  /** What reached the transport, in order. */
  const log: string[] = [];

  const connection = {
    state: 'connecting',
    socket_id: '1.1',
    bind(event: string, listener: Listener) {
      const set = connectionListeners.get(event) ?? new Set();
      connectionListeners.set(event, set);
      set.add(listener);
    },
    unbind(event: string, listener: Listener) {
      connectionListeners.get(event)?.delete(listener);
    }
  };

  function channelFor(name: string) {
    const events = channels.get(name) ?? new Map<string, Set<Listener>>();
    if (!channels.has(name)) {
      channels.set(name, events);
      log.push(`subscribe ${name}`);
    }
    return {
      bind(event: string, listener: Listener) {
        const set = events.get(event) ?? new Set();
        events.set(event, set);
        set.add(listener);
        return this;
      },
      unbind(event?: string, listener?: Listener) {
        if (!event) events.clear();
        else if (listener) events.get(event)?.delete(listener);
        else events.delete(event);
        return this;
      },
      bind_global() {
        return this;
      },
      unbind_global() {
        return this;
      }
    };
  }

  return {
    connection,
    log,
    /** Set to make `subscribe` throw for a channel, as pusher-js does without encryption support. */
    failSubscribe: new Set<string>(),
    subscribe(name: string) {
      if (this.failSubscribe.has(name)) {
        throw new Error(`cannot subscribe to ${name}`);
      }
      return channelFor(name);
    },
    unsubscribe(name: string) {
      log.push(`unsubscribe ${name}`);
      channels.delete(name);
    },
    signin() {},
    disconnect() {},
    /** How many listeners the connection still has, across all its events. */
    connectionListenerCount: () =>
      [...connectionListeners.values()].reduce(
        (total, set) => total + set.size,
        0
      ),
    /** The server broadcasts an event, under the name it has on the wire. */
    broadcast(channel: string, event: string, payload: unknown) {
      for (const listener of new Set(channels.get(channel)?.get(event))) {
        listener(payload);
      }
    },
    /** Like pusher-js: `state_change` first, then the state's own event. */
    setState(next: string) {
      const previous = connection.state;
      connection.state = next;
      for (const listener of new Set(connectionListeners.get('state_change'))) {
        listener({ previous, current: next });
      }
      for (const listener of new Set(connectionListeners.get(next))) {
        listener();
      }
    }
  };
}

function createHarness() {
  const pusher = createPusherFake();
  const echo = new Echo({
    broadcaster: 'reverb',
    key: 'app-key',
    // The fake is structural; Echo types this option as the pusher-js class.
    client: pusher as never,
    withoutInterceptors: true
  });
  const app = createApp({});
  const pinia = createPinia();
  app.use(pinia);
  // Passing the real instance is itself the check that it fits `EchoLike`.
  app.use(PiniaColada, { plugins: [PiniaColadaLaravelEcho({ echo })] });
  return { pusher, echo, queryCache: useQueryCache(pinia) };
}

const noopQuery = async () => 'data';

/**
 * Echo's hold count arrived in 2.6.5. Reaching it through {@link EchoLike}
 * keeps this file compiling against the peer range's lower end, where the
 * method does not exist and the tests that need it are skipped.
 */
const echoCountsHolds =
  typeof (Echo.prototype as EchoLike).share === 'function';

function shareChannel(echo: EchoLike, name: string) {
  const held = echo.share?.(name, 'private');
  if (!held) throw new Error('this Echo has no share()');
  return held;
}

describe('with the real laravel-echo', () => {
  describe('type surface', () => {
    it('accepts an Echo instance of any broadcaster as EchoLike', () => {
      expectTypeOf<Echo<'reverb'>>().toExtend<EchoLike>();
      expectTypeOf<Echo<'pusher'>>().toExtend<EchoLike>();
      expectTypeOf<Echo<'ably'>>().toExtend<EchoLike>();
      expectTypeOf<Echo<'socket.io'>>().toExtend<EchoLike>();
      expectTypeOf<Echo<keyof Broadcaster>>().toExtend<EchoLike>();
    });

    it('still accepts an instance that has no share()', () => {
      // What every Echo before 2.6.5 looks like, and every double written
      // against the interface as it was.
      expectTypeOf<Omit<Echo<'reverb'>, 'share'>>().toExtend<EchoLike>();
      expectTypeOf<Omit<EchoLike, 'share'>>().toExtend<EchoLike>();
    });
  });

  describe('subscription lifecycle', () => {
    it('subscribes, delivers under Echo’s event names, and unsubscribes', () => {
      const { pusher, queryCache } = createHarness();
      const onDotted = vi.fn();
      const onNamespaced = vi.fn();
      const entry = queryCache.ensure({
        key: ['orders'],
        query: noopQuery,
        echo: {
          channel: 'orders',
          listen: { '.OrderUpdated': onDotted, OrderShipped: onNamespaced }
        }
      });

      expect(pusher.log).toEqual(['subscribe private-orders']);

      pusher.broadcast('private-orders', 'OrderUpdated', { id: 1 });
      pusher.broadcast('private-orders', 'App\\Events\\OrderShipped', {
        id: 2
      });

      expect(onDotted).toHaveBeenCalledOnce();
      expect(onDotted.mock.calls[0]![0]).toEqual({ id: 1 });
      expect(onNamespaced).toHaveBeenCalledOnce();

      queryCache.remove(entry);

      expect(pusher.log).toEqual([
        'subscribe private-orders',
        'unsubscribe private-orders'
      ]);
    });

    it.each([
      ['public', 'orders'],
      ['private', 'private-orders'],
      ['encryptedPrivate', 'private-encrypted-orders'],
      ['presence', 'presence-orders']
    ] as const)(
      'opens and leaves a %s channel under Echo’s own name',
      (visibility, prefixed) => {
        const { pusher, queryCache } = createHarness();
        const entry = queryCache.ensure({
          key: ['orders', visibility],
          query: noopQuery,
          echo: { channel: 'orders', visibility, listen: {} }
        });
        queryCache.remove(entry);

        expect(pusher.log).toEqual([
          `subscribe ${prefixed}`,
          `unsubscribe ${prefixed}`
        ]);
      }
    );

    it('leaves the old page after collection and keeps the new page live', async () => {
      vi.useFakeTimers();
      const { pusher, queryCache } = createHarness();
      try {
        const filter = reactive({ page: 1 });
        const ensurePage = () =>
          queryCache.ensure({
            key: ['orders', filter],
            query: noopQuery,
            gcTime: 10,
            echo: {
              channel: () => `orders.${filter.page}`,
              listen: {
                '.Updated': (value: string, ctx) => ctx.setQueryData(value)
              }
            }
          });
        const scope = effectScope(true);
        const first = ensurePage();
        queryCache.track(first, scope);
        filter.page = 2;
        const second = ensurePage();
        queryCache.track(second, scope);
        queryCache.untrack(first, scope);
        pusher.broadcast('private-orders.2', 'Updated', 'page two');

        await vi.advanceTimersByTimeAsync(10);
        expect(queryCache.caches.has(first.keyHash)).toBe(false);
        expect(queryCache.caches.get(second.keyHash)).toBe(second);
        pusher.broadcast('private-orders.1', 'Updated', 'late page one');
        expect(second.state.value.data).toBe('page two');
        expect(queryCache.caches.has(first.keyHash)).toBe(false);
        expect(pusher.log).toEqual([
          'subscribe private-orders.1',
          'subscribe private-orders.2',
          'unsubscribe private-orders.1'
        ]);
        pusher.broadcast('private-orders.2', 'Updated', 'still live');
        expect(second.state.value.data).toBe('still live');
      } finally {
        queryCache.$dispose();
        vi.useRealTimers();
      }
    });

    it('keeps no hold on a channel that failed to open', () => {
      const { pusher, queryCache } = createHarness();
      const options = {
        key: ['orders'],
        query: noopQuery,
        echo: {
          channel: 'orders',
          visibility: 'encryptedPrivate',
          listen: {}
        }
      } as const;
      pusher.failSubscribe.add('private-encrypted-orders');

      expect(() => queryCache.ensure(options)).toThrow('cannot subscribe');

      // Once the transport can open it, the channel is given back in full.
      pusher.failSubscribe.clear();
      const entry = queryCache.ensure(options);
      expect(queryCache.ensure(options)).toBe(entry);
      queryCache.remove(entry);

      expect(pusher.log).toEqual([
        'subscribe private-encrypted-orders',
        'unsubscribe private-encrypted-orders'
      ]);
    });

    it('unsubscribes everything and lets go of the connection when the cache scope ends', () => {
      const { pusher, queryCache } = createHarness();
      const onUpdated = vi.fn();
      queryCache.ensure({
        key: ['orders', 'list'],
        query: noopQuery,
        echo: { channel: 'orders', listen: { '.OrderUpdated': onUpdated } }
      });
      queryCache.ensure({
        key: ['orders', 'count'],
        query: noopQuery,
        echo: { channel: 'orders', listen: {} }
      });
      queryCache.ensure({
        key: ['users'],
        query: noopQuery,
        echo: { channel: 'users', visibility: 'presence', listen: {} }
      });
      expect(pusher.connectionListenerCount()).toBeGreaterThan(0);

      queryCache.$dispose();

      expect(pusher.log).toEqual([
        'subscribe private-orders',
        'subscribe presence-users',
        'unsubscribe private-orders',
        'unsubscribe presence-users'
      ]);
      expect(pusher.connectionListenerCount()).toBe(0);
      pusher.broadcast('private-orders', 'OrderUpdated', {});
      expect(onUpdated).not.toHaveBeenCalled();
    });
  });

  describe('connection awareness', () => {
    it('treats the first connect as no reconnect, and a drop that recovers as exactly one', async () => {
      const { pusher, queryCache } = createHarness();
      const query = vi.fn(noopQuery);
      const entry = queryCache.ensure({
        key: ['orders'],
        query,
        staleTime: 1000,
        echo: {
          channel: 'orders',
          listen: {},
          staleTime: Number.POSITIVE_INFINITY
        }
      });
      queryCache.track(entry, effectScope(true));
      await queryCache.fetch(entry);

      // The socket is still connecting when the first query appears, which is
      // the normal order in an application.
      expect(entry.options?.staleTime).toBe(1000);

      pusher.setState('connected');
      expect(entry.options?.staleTime).toBe(Number.POSITIVE_INFINITY);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(query).toHaveBeenCalledTimes(1);

      // pusher-js announces a state twice, and a drop passes through several.
      pusher.setState('connecting');
      expect(entry.options?.staleTime).toBe(1000);
      pusher.setState('unavailable');
      pusher.setState('connecting');
      pusher.setState('connected');

      await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(query).toHaveBeenCalledTimes(2);
      expect(entry.options?.staleTime).toBe(Number.POSITIVE_INFINITY);
    });

    it('marks an unused entry stale on reconnect even while relaxed to Infinity', async () => {
      const { pusher, queryCache } = createHarness();
      pusher.setState('connected');
      const query = vi.fn(noopQuery);
      const entry = queryCache.ensure({
        key: ['orders'],
        query,
        echo: {
          channel: 'orders',
          listen: {},
          staleTime: Number.POSITIVE_INFINITY
        }
      });
      await queryCache.fetch(entry);
      expect(entry.stale).toBe(false);

      pusher.setState('connecting');
      pusher.setState('connected');
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Nothing is using it, so it is not refetched — but the next use will.
      expect(query).toHaveBeenCalledTimes(1);
      expect(entry.stale).toBe(true);
    });
  });

  /**
   * A channel has one subscription per connection, whoever asked for it. From
   * 2.6.5 on Echo counts the holders, and `useEcho()` is one of them — so both
   * directions of sharing a channel with a component have to work.
   */
  describe.runIf(echoCountsHolds)(
    'a channel shared with another holder',
    () => {
      it('stays subscribed for the other holder when the query entry is removed', () => {
        const { pusher, echo, queryCache } = createHarness();
        const held = shareChannel(echo, 'orders');
        const onComponent = vi.fn();
        held.channel.listen('.OrderUpdated', onComponent as never);

        const entry = queryCache.ensure({
          key: ['orders'],
          query: noopQuery,
          echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
        });
        queryCache.remove(entry);

        expect(pusher.log).toEqual(['subscribe private-orders']);
        pusher.broadcast('private-orders', 'OrderUpdated', {});
        expect(onComponent).toHaveBeenCalledOnce();

        held.release();
        expect(pusher.log).toEqual([
          'subscribe private-orders',
          'unsubscribe private-orders'
        ]);
      });

      it('stays subscribed for the query when the other holder releases', () => {
        const { pusher, echo, queryCache } = createHarness();
        const held = shareChannel(echo, 'orders');
        const onFirst = vi.fn();
        const first = queryCache.ensure({
          key: ['orders', 'list'],
          query: noopQuery,
          echo: { channel: 'orders', listen: { '.OrderUpdated': onFirst } }
        });

        held.release();

        expect(pusher.log).toEqual(['subscribe private-orders']);
        pusher.broadcast('private-orders', 'OrderUpdated', {});
        expect(onFirst).toHaveBeenCalledOnce();

        // An entry arriving afterwards joins a channel that is still alive.
        const onSecond = vi.fn();
        const second = queryCache.ensure({
          key: ['orders', 'count'],
          query: noopQuery,
          echo: { channel: 'orders', listen: { '.OrderUpdated': onSecond } }
        });
        pusher.broadcast('private-orders', 'OrderUpdated', {});
        expect(onSecond).toHaveBeenCalledOnce();

        queryCache.remove(first);
        expect(pusher.log).toEqual(['subscribe private-orders']);
        queryCache.remove(second);
        expect(pusher.log).toEqual([
          'subscribe private-orders',
          'unsubscribe private-orders'
        ]);
      });

      it('survives leaveUnheld(), which is how useEcho() cleans up', () => {
        const { pusher, echo, queryCache } = createHarness();
        const onQuery = vi.fn();
        queryCache.ensure({
          key: ['orders'],
          query: noopQuery,
          echo: { channel: 'orders', listen: { '.OrderUpdated': onQuery } }
        });

        (echo as unknown as { leaveUnheld(name: string): void }).leaveUnheld(
          'orders'
        );

        expect(pusher.log).toEqual(['subscribe private-orders']);
        pusher.broadcast('private-orders', 'OrderUpdated', {});
        expect(onQuery).toHaveBeenCalledOnce();
      });

      it('gives back only its own hold when the cache scope ends', () => {
        const { pusher, echo, queryCache } = createHarness();
        const held = shareChannel(echo, 'orders');
        const onComponent = vi.fn();
        held.channel.listen('.OrderUpdated', onComponent as never);
        queryCache.ensure({
          key: ['orders'],
          query: noopQuery,
          echo: { channel: 'orders', listen: { '.OrderUpdated': () => {} } }
        });
        queryCache.ensure({
          key: ['users'],
          query: noopQuery,
          echo: { channel: 'users', listen: {} }
        });

        queryCache.$dispose();

        // The plugin's own channel is gone, the shared one is not.
        expect(pusher.log).toEqual([
          'subscribe private-orders',
          'subscribe private-users',
          'unsubscribe private-users'
        ]);
        pusher.broadcast('private-orders', 'OrderUpdated', {});
        expect(onComponent).toHaveBeenCalledOnce();
      });
    }
  );
});
