# Startup cost of the complete feature (feat/comms f2385ab76, tree 618fb2ab)

Command (reviewer B's, run alone on the machine after the final verify, load average about 10 on 16 cores, with every `PI_SUBAGENT_*` variable unset and `TMPDIR=/home/devkit/tmp-verify`):

    hyperfine -N --warmup 3 --runs 20 --export-json startup-hyperfine.json \
      'pi -ne --offline --no-mcp --help' \
      'pi -ne --offline --no-mcp -e src/index.ts --help' \
      'pi -ne --offline --no-mcp -e src/tools/subagent-done.ts --help'

Medians of 20 runs (`summary.instructions.median` in the JSON; wall time on a loaded machine is noise):

| Command | Median instructions | Over bare Pi | Median wall | Peak RSS |
| --- | --- | --- | --- | --- |
| bare Pi (`--help`) | 2,407,945,670 | 0 | 0.870 s | 129.5 MiB |
| main extension (`-e src/index.ts`) | 3,092,241,546 | +684.3 M (+28.4%) | 1.279 s | 152.1 MiB |
| child extension graph (`-e src/tools/subagent-done.ts`) | 3,132,408,440 | +724.5 M (+30.1%) | 1.271 s | 155.1 MiB |

Comparison with the measurement before the feature code (ticket 03's `validation/03/hyperfine-base-3bdf3db5a.json`, the tree after ticket 01: ADR only): bare Pi 2,373,524,472; main extension 2,895,505,708, that is +522.0 M (+22.0%) over bare. The main extension's own startup overhead therefore grew from 522.0 M to 684.3 M instructions: +162 M, which is +5.6% of the total startup of a session that loads the extension (3.09 G against the base's 2.90 G, bare Pi itself moved +1.4% between the two measurements). The per-ticket measurements (03, 04, 09, 11: each under 1.3%) summed with the later tickets (05, 08, 10, 12 to 15, not measured individually) give this cumulative figure.

Reading: no second copy of typebox, pi-ai or pi-tui is loaded (the child graph stays typebox-free; `check:dead-code` and the lint confine the imports), so the growth is the new modules' own evaluation at startup (the receiver, the directory and ownership, the question path, the durable turn, the alerts). The candidate reduction, already noted in the ticket 04 review, is to load the messaging and directory modules at the first launch or the first letter instead of at startup; it is a follow-up, not part of this feature.
