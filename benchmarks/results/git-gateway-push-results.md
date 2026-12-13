# Git gateway push: server memory, 2026-12-13

How much of tavya's server a large push through the Git gateway (`/git/github/…`, wiki `features/github-gateway`) uses. Produced by [`benchmarks/git-gateway-push.ts`](../git-gateway-push.ts) (`node --import tsx benchmarks/git-gateway-push.ts`; `GATEWAY_BENCH_MB` sets the size, default 1100, legibench3#27's). Raw numbers: [git-gateway-push-1100mb-2026-12-13.json](git-gateway-push-1100mb-2026-12-13.json).

## Method

Incompressible files are pushed through `GithubGitGateway`, running in the measuring process, to a fake GitHub (`git http-backend`) in another process. The gateway process's resident memory is sampled every 50 ms. The machine had 8 CPUs, 8 GB and Node 22.16.0.

## Results

| Run | Data | Time | Gateway RSS growth | Heap peak |
|---|---|---|---|---|
| One push | 1.15 GB | 191 s | +20 MB | 10 MB |
| Four concurrent pushes | 4 × 275 MB | 24 s | +9 MB | 15 MB |

Memory does not grow with the push's size: the gateway streams the pack and holds only the ref commands it checks. The single push's time is spent by the client's `git pack-objects`, not by the gateway: the same bytes split across four pushes took 24 s.
