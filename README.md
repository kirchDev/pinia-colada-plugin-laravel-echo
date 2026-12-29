<div align="center">

# 🧩 @kirchdev/pinia-colada-plugin-laravel-echo

**Pinia Colada queries fed by Laravel Echo — and invalidated when the websocket drops and comes back**

[![npm Version](https://img.shields.io/npm/v/@kirchdev/pinia-colada-plugin-laravel-echo.svg?style=flat-square&color=4f46e5)](https://www.npmjs.com/package/@kirchdev/pinia-colada-plugin-laravel-echo)
[![Downloads](https://img.shields.io/npm/dm/@kirchdev/pinia-colada-plugin-laravel-echo.svg?style=flat-square&color=4f46e5)](https://www.npmjs.com/package/@kirchdev/pinia-colada-plugin-laravel-echo)
[![Tests](https://img.shields.io/github/actions/workflow/status/kirchDev/pinia-colada-plugin-laravel-echo/ci.yml?branch=dev&style=flat-square&label=tests)](https://github.com/kirchDev/pinia-colada-plugin-laravel-echo/actions/workflows/ci.yml)
[![Node Version](https://img.shields.io/node/v/@kirchdev/pinia-colada-plugin-laravel-echo.svg?style=flat-square&color=8993be)](https://www.npmjs.com/package/@kirchdev/pinia-colada-plugin-laravel-echo)
[![License: MIT](https://img.shields.io/npm/l/@kirchdev/pinia-colada-plugin-laravel-echo.svg?style=flat-square&color=10b981)](LICENSE)

</div>

---

```ts
useQuery({
  key: () => ['notifications', 'list', userId.value],
  query: () => $fetch('/me/notifications'),
  echo: {
    channel: () => `App.Models.User.${userId.value}`,
    listen: {
      '.NotificationBroadcasted': (payload, { setQueryData }) =>
        setQueryData<Notification[]>((old) => [payload, ...(old ?? [])])
    }
  }
});
```

That's it. The channel is subscribed while the cache entry lives, left when it is removed — and the connection itself becomes part of the cache's validity.

## 🤔 Why

Tying Colada and Echo together is per-call-site work today: subscribe on mount, mutate the cache in the handler, leave the channel on unmount, and — the part everyone forgets — deal with the socket dropping.

**A websocket drops.** A tunnel, standby, a wifi handover. From that moment the client silently misses events, while the cache holds data that looks fresh and is not, with nothing anywhere reporting it. A user watches a counter that stopped being true.

Echo exposes `ConnectionStatus`. This plugin turns it into one rule for every query that opts in:

| Connection   | Behaviour                                                              |
| :----------- | :--------------------------------------------------------------------- |
| connected    | events keep the cache current — `echo.staleTime` relaxes refetching     |
| disconnected | the query's own `staleTime` is restored: normal refetch behaviour again |
| reconnected  | the entry is invalidated once, to pick up whatever was missed           |

## 📦 Install & run

```bash
pnpm add @kirchdev/pinia-colada-plugin-laravel-echo
```

`@pinia/colada`, `laravel-echo` and `vue` are peers — you already have them.

| Peer            | Supported            |
| :-------------- | :------------------- |
| `@pinia/colada` | `^1.4.0 \|\| ^2.0.0` |
| `laravel-echo`  | `^2.3.0`             |
| `vue`           | `^3.5.0`             |

Echo reports its connection status from 2.3 on. [Sharing a channel](#sharing-a-channel-with-other-code) needs 2.6.5. Pinia Colada itself requires a newer Vue 3.5 patch release.

Upgrading from an earlier release? Read [Upgrade the peers](docs/2.guides/2.upgrade-the-peers.md).

```ts
// main.ts
import { PiniaColada } from '@pinia/colada';
import { PiniaColadaLaravelEcho } from '@kirchdev/pinia-colada-plugin-laravel-echo';

app.use(createPinia());
app.use(PiniaColada, {
  plugins: [PiniaColadaLaravelEcho({ echo: myEchoInstance })]
});
```

Using [`@laravel/echo-vue`](https://github.com/laravel/echo), whose instance is configured lazily, pass its getter instead — the plugin resolves it the first time a query needs it:

```ts
import { echo } from '@laravel/echo-vue';

PiniaColadaLaravelEcho({ echo: () => echo() });
```

> [!TIP]
> Under SSR there is no Echo instance. Return `null` from the getter there and every `echo` query is simply left alone — no subscription, no error, the query behaves exactly as if the option were absent.

## ✨ Features

- **📡 Subscription follows the cache** — a channel is joined when the entry is created and left when it is removed, with no component lifecycle involved.
- **🔌 Connection-aware validity** — the reason this is a plugin and not a composable. A dropped connection restores normal refetching; a restored one invalidates exactly once.
- **🔢 Reference-counted channels** — two queries on one channel keep it open until both are gone, so removing one never makes the other go deaf.
- **🤝 Shared channels** — with `laravel-echo` 2.6.5 or later, a query and `useEcho()` can listen on the same channel. Echo leaves it after the last holder releases.
- **🚚 No opinion about the payload** — the handler gets what Echo delivered and a cache handle. How a row is inserted, replaced or counted is yours.
- **🔀 Every transport** — Echo already abstracts Reverb, Pusher, Ably and Socket.io, and this plugin talks only to Echo. That is why the package is named for `laravel-echo` and not for Reverb.

## ⚙️ The `echo` query option

| Key                     | Default     | What it controls                                                                       |
| :---------------------- | :---------- | :------------------------------------------------------------------------------------- |
| `channel`               | —           | Channel name **without** the visibility prefix, or a getter for it.                     |
| `visibility`            | `'private'` | `'public'`, `'private'`, `'encryptedPrivate'` or `'presence'`.                           |
| `listen`                | —           | Event name → handler. A name starting with `.` skips Laravel's namespace, as ever.      |
| `staleTime`             | unset       | `staleTime` to use **while the connection is up**. Left unset, staleness is untouched.   |
| `invalidateOnReconnect` | `true`      | Invalidate this entry once when the connection comes back.                               |

`encryptedPrivate` needs a transport with encrypted channels. Echo's Socket.io connector has none, and `pusher-js` needs its encryption support. If a channel cannot be opened or a listener cannot be registered, the error is thrown where the query is created and the plugin keeps no listener or hold for that query.

Each handler is called with the broadcast payload and a context bound to the entry that declared it: `event`, `key`, `entry`, `queryCache`, `setQueryData`, `getQueryData` and `invalidate`.

> [!IMPORTANT]
> `channel` is resolved **once**, when the cache entry is created. Anything the name depends on therefore belongs in the query `key` too — otherwise a changed user id produces a query that is still listening on the old channel.

### Relaxing staleness while connected

Events keep the cache current as long as they arrive, so a live query often needs no refetch on mount or on focus at all. `staleTime: Infinity` says exactly that — and the moment the connection drops it is dropped, because from then on nothing is keeping the query current:

```ts
useQuery({
  key: () => ['notifications', 'list', userId.value],
  query: () => $fetch('/me/notifications'),
  staleTime: 30_000, // what applies whenever the socket is down
  echo: {
    channel: () => `App.Models.User.${userId.value}`,
    staleTime: Number.POSITIVE_INFINITY, // what applies while it is up
    listen: { '.NotificationBroadcasted': onNotification }
  }
});
```

### When the refetch after a reconnect fails

The query reports it like any other failed fetch. `status` is `'error'`, `error` holds the failure and the previous `data` stays. No promise rejection is left unhandled.

### Sharing a channel with other code

A channel has one subscription per connection. Leaving it ends it for every listener.

With `laravel-echo` 2.6.5 or later, the plugin holds each channel through [`echo.share()`](https://github.com/laravel/echo/releases/tag/v2.6.5). It releases that hold when the last query on the channel is removed or the cache is disposed. Echo leaves the channel after the last holder releases. `useEcho()` from `@laravel/echo-vue` 2.6.5 holds channels the same way, so a query and a component can share one.

| Call                                                                     | Effect on a query listening on the channel       |
| :----------------------------------------------------------------------- | :----------------------------------------------- |
| `useEcho().leave()`, `useEcho().leaveChannel()`                          | None. The composable releases its own hold.      |
| `echo.leaveUnheld(name)`                                                 | None. Held channels are skipped.                 |
| `echo.leave(name)`, `echo.leaveChannel(name)`, `echo.leaveAllChannels()` | The query stops receiving events, with no error. |

After one of the calls in the last row, queries created later on that channel stay silent as well. They receive events again once every query on the channel has been removed and a new one subscribes.

> [!WARNING]
> With `laravel-echo` 2.3 to 2.6.4 or a custom Echo instance without `share()`, the plugin calls `leaveChannel()` when its last query on a channel is removed. Use a channel either from queries or from other code in that case.

The plugin checks the Echo instance it receives for `share()`. `@laravel/echo-vue` bundles its own Echo, so its version decides when you pass `echo()`.

## 📘 TypeScript

Importing the package augments `@pinia/colada`, so `echo` is a typed option on `useQuery()` with no further setup.

`EchoLike` describes the Echo instance the plugin accepts. Its `share()` member is optional, so an existing test double keeps type-checking and uses the `leaveChannel()` path. If your connector implements `share()`, it must return the same cached channel as the channel constructor for a given name and visibility.

The cache handles carry their own type parameter — `setQueryData<Notification[]>(…)` — rather than inheriting the query's. That is deliberate: reaching the query's data type from inside a handler would put it in a contravariant position of `UseQueryOptions`, and merely installing this plugin would then stop a typed `UseQueryEntry` from fitting the plain one that `queryCache.invalidate()`, `cancel()`, `track()` and `remove()` all take. A plugin has no business making the library it extends stricter.

## 🤝 Contributing

PRs welcome. Conventional Commits required (enforced via commitlint), and `pnpm check` is the CI gate — the full workflow is in [CONTRIBUTING.md](CONTRIBUTING.md).

## 🛣️ Versioning

[Semantic Versioning](https://semver.org/) via [bumpthis](https://github.com/kirchDev/bumpthis) — see [CHANGELOG.md](CHANGELOG.md).

## 📄 License

[MIT](LICENSE) © [Titus Kirch](https://github.com/TitusKirch/) / [IT-Dienstleistungen Titus Kirch](https://kirch.dev)
