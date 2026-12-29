---
title: "Use Echo's shared channel API when available"
description: 'Hold channels through echo.share() when the Echo instance has it, and keep leaveChannel() as the fallback.'
status: 'accepted'
date: '2026-12-29'
---

# ADR-0004 — Use Echo's shared channel API when available

## Context

The plugin left a channel with `leaveChannel()` when its last query on it was removed. A channel has one subscription per connection, so that call ended it for every other listener too.

`laravel-echo` 2.6.5 added `share()`. A caller takes a hold and releases it later, and Echo leaves the channel after the last release. `useEcho()` from `@laravel/echo-vue` 2.6.5 uses it.

Tests against the real client showed the conflict in both directions. Removing a query silenced a component on the same channel. Unmounting the component silenced the query and every query created on that channel afterwards.

The peer range starts at `laravel-echo` 2.3, and consumers implement `EchoLike` in their own test doubles.

## Decision

We will hold a channel through `share()` when the Echo instance has it. The plugin takes one hold per channel and releases it once, when the last query on the channel is removed or the cache scope ends.

We will keep opening the channel through its constructor and calling `leaveChannel()` when the instance has no `share()`.

`share()` is an optional member of `EchoLike`.

## Consequences

With `laravel-echo` 2.6.5 or later, a query and other code can share a channel as long as that code also uses `share()`.

An older Echo and existing test doubles keep their behaviour and still type-check. On them a channel needs a single owner.

The suite has to cover both paths. The tests for the shared path skip on an Echo without `share()`, so the development dependency has to stay at 2.6.5 or later.

`echo.leave()`, `echo.leaveChannel()` and `echo.leaveAllChannels()` ignore holds. The plugin cannot detect those calls. The limit is documented.

`share()` in `laravel-echo` 2.6.5 counts a hold before it opens the channel, and Echo has no public way to drop a hold without its handle. The plugin therefore opens the channel through its constructor before it calls `share()`. Echo's connectors cache channels, so this adds no second subscription.

## Alternatives considered

**Require `laravel-echo` 2.6.5 and drop the fallback.** One code path. Rejected because it excludes Echo versions that work today and turns an optional interface member into a required one, which breaks existing doubles.

**Keep `leaveChannel()` and document that channels must not be shared.** No code change. Rejected because the failure is silent and conflicts with the default behaviour of `useEcho()`.
