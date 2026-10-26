# Startup cost, base 3bdf3db5a vs final tree (hyperfine 2.0, 15 runs, median instructions)

| command | base | final | delta |
| --- | --- | --- | --- |
| pi -ne --offline --no-mcp --help | 2,368,729,771 | 2,372,047,884 | +3,318,113 (+0.14%) |
| pi -ne --offline --no-mcp -e src/index.ts --help | 2,931,578,152 | 2,939,435,984 | +7,857,832 (+0.27%) |
| pi -ne --offline --no-mcp -e src/tools/subagent-done.ts --help | 3,000,385,718 | 3,006,993,090 | +6,607,372 (+0.22%) |

Extension cost = the -e row minus the bare row of the same run:
- base: main graph +562,848,381, child graph +631,655,947
- final: main graph +567,388,100, child graph +634,945,206
