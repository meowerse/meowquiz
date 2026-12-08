# Motion

Design note for the live game: what moves, how, and what must not. Skills consulted while
shaping it: `emil-design-eng` (frequency rule, easing, durations), `animation-performance`
(composite-only properties, off-main-thread). The View Transitions design follows the platform
API directly (no skill loaded for it).

## Principles

1. **Motion explains where something came from.** The audience must see which tile opened: the tile
   becomes the question, and the verdict collapses back into the tile it answered.
2. **Frequency decides.** The board is used every minute, so tile hover/press is a 1px lift and a
   0.97 press, nothing more. Keyboard-driven actions (Space/Enter/Escape on a verdict) still morph today: the state change runs
   one frame later inside the transition callback. That is a known trade-off, listed as a follow-up
   (skip the morph for keyboard-initiated changes).
3. **Projector-safe.** One shared element at a time, no looping motion, no flashing, no full-screen
   colour pulses. The verdict colour is a static tint; only the icon pops once.
4. **Quiet by default.** `ease-out` for entrances, no `ease-in`, nothing above `--motion-dur-hero`
   (320 ms), stagger steps of 40 ms.

## Tokens

Source: `design/tokens.json` (`motion`), generated into `src/styles/tokens.gen.css` by
`bun run tokens`. Components and CSS use the variables, never literal durations.

| Token                  | Value                             | Use                                                   |
| ---------------------- | --------------------------------- | ----------------------------------------------------- |
| `--motion-dur-instant` | 90 ms                             | pressed state                                         |
| `--motion-dur-fast`    | 140 ms                            | hover, tile feedback, stagger base                    |
| `--motion-dur-base`    | 200 ms                            | root cross-fade between stages                        |
| `--motion-dur-enter`   | 280 ms                            | verdict icon / word / score entrance                  |
| `--motion-dur-exit`    | 180 ms                            | dismissals, docked bar                                |
| `--motion-dur-hero`    | 320 ms                            | tile to question morph (the longest thing in the app) |
| `--motion-ease-out`    | `cubic-bezier(0.23, 1, 0.32, 1)`  | default entrance                                      |
| `--motion-ease-in-out` | `cubic-bezier(0.77, 0, 0.175, 1)` | on-screen movement                                    |
| `--motion-ease-drawer` | `cubic-bezier(0.32, 0.72, 0, 1)`  | the hero morph                                        |

## What animates

| What                                                          | How                                                                                                                                               | Where                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Tile to question, question back to tile, verdict back to tile | View Transitions API, shared name `hero`, started by `src/ui/motion.ts` (`transition()` for the host, `useStagedView()` for the audience replica) | host and projector, same code |
| Other stage changes (question to verdict, board to results)   | root cross-fade (`--motion-dur-base`)                                                                                                             | both                          |
| Verdict icon, word, score, team, actions                      | CSS keyframes, staggered, `both` fill                                                                                                             | verdict screen                |
| Auto-return countdown                                         | CSS `scaleX` drain on a track (compositor only), label updates once per second                                                                    | verdict screen, docked bar    |

Without the View Transitions API (older Firefox/Safari) the change is applied immediately and the
stage gets one soft `stage-in` entrance (`@supports not (view-transition-name: none)`).

## What must not animate

- Layout properties (`width`, `height`, `top`, `margin`, grid tracks). The morph is the browser's
  own snapshot scaling, not a layout animation.
- The answer text. It is never part of a transition before the host reveals it: the audience's
  new-state snapshot only contains what the redacted view contains.
- Anything on the timer ring except what already exists; the countdown is never a looping effect.
- Input: the `::view-transition` overlay has `pointer-events: none`, so clicks reach the page while a
  morph plays; a state change started from a click or key lands one frame later (the update runs in
  the transition callback).

## Reduced motion

Honoured from two sources: the OS `prefers-reduced-motion` and the in-app setting
(`html[data-reduced-motion="true"]`, which the projector copies from the host).

- `motionAllowed()` is false: no view transition is started, the state changes at once.
- The global rule clamps CSS animations to 0.01 ms and transitions to 0 s (an instant, opacity-only result).
- The countdown bar is hidden (a drain would snap to empty); the label still counts the seconds.

## Performance rules

- Only `transform` and `opacity` are animated by our CSS; the countdown and verdict entrance run on
  the compositor, the hero morph is a browser-owned snapshot animation.
- No per-frame React state: the countdown bar animation is frozen at mount, the label re-renders at
  4 Hz and only changes text once a second.
- `will-change` is not used; nothing here needed it.
- View transitions skip when the window is hidden, so a backgrounded projector never queues them.

## Verdict auto-return

Setting `verdictAutoReturn` (off / 3 / 5 / 8 / 10 s, default 5). The clock that owns the verdict
owns the countdown:

| Mode                       | Owner                                              | Wire                                                                                                                            |
| -------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Solo / local second window | the host window (`Date.now()`)                     | `VerdictInfo.returnAt/returnMs` in the BroadcastChannel view, `SYNC_PROTOCOL_VERSION` 5                                         |
| Connected room             | the room (server clock, `award_points.autoReturn`) | same fields in the strict zod verdict; clients rebase `returnAt` like `timerEndsAt` and end the verdict locally at that instant |

Any operator action wins: pointer or key on the host window, "Stay here", an open dialog, or the
phone remote's `hold_verdict` cancels the countdown (the verdict then stays until "Next"). Undo is
unaffected: the board keeps its Undo button after the verdict has gone.
