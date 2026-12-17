# Lifecycles

Currents Desk is built as explicit state machines: every long-lived thing has a
small set of named states, and only the transitions drawn here move between
them. This page covers installing, running and signing in. Bots, deals, orders
and accounts have their own machines in the server code.

## Install and update

Recorded in `install.state` in the install folder, so a run cut short is
finished or undone by the next one.

```
installed | none ──► staging ──► swapped ──► installed
                       │            └── no answer ──► rolled-back (previous copy running again)
                       └── failure ──► stage removed, previous copy untouched
```

- **staging**: Node found or downloaded, the download checked against its
  SHA-256, the new copy built beside the old one. Nothing running has changed.
- **swapped**: the old copy stopped and moved aside, the new copy in place.
- **installed**: the new copy answered its health check; the old copy is deleted.
- **rolled-back**: the new copy did not answer, so the old one is back and running.

When a run starts and finds `swapped` with a previous copy still present, it puts
the previous copy back first. When it finds `staging`, it deletes the half-made
stage. `currents-desk status` reports any state other than `installed`.
`currents-desk update` is the same machine started from the download.

## The running desk

```
stopped ──start──► starting ──health answers──► running
   ▲                  └── no answer in 30 s ──► failed (see: currents-desk logs)
   └──────── stop ◄──────────────────────────────┘
```

The login service (launchd, systemd or the Windows task) restarts `running` after
a crash. `currents-desk status` answers from the health check, not from the
service manager, so "running" always means "answering".

## A sign-in session (server desks)

`nextSession` in `rebuild/server/src/http/auth.ts`.

```
(none) ──sign in──► active ──use──► active
                      ├── use after 12 h idle ──► ended(idle)
                      ├── use after 7 days ─────► ended(expired)
                      ├── sign out ─────────────► ended(signed-out)
                      └── password changed ─────► ended(password-changed)
```

`ended` is final. Only active sessions are kept, as the SHA-256 of their token,
in memory; a restart ends them all.

## Sign-in attempts from one address

`nextAttempt` in the same file.

```
open(n failures in 15 min) ──fail, n+1 < 5──► open(n+1)
open ──fifth failure in 15 min──► locked(15 min)
open ──correct password──► open(0)
locked ──15 minutes pass──► open(0)
locked ──anything else──► locked   (the password is not even checked)
```
