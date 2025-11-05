# SI-MAP

State-inconsistency manual analysis program.

![Demo of the software](Demo.png "Demo")

SI tooling is really bad, so here is a timeless visualizer you can use to step through all SI detector findings (built for Slither detection).

It is a tri-pane (quad-pane if you count UI for cycling through findings) view of the detector findings, the read location(s), and the write(s) locations. You can also toggle ablations and contracts.

### Getting started

To run it:

```
cd manual_analysis
OUT_DIR=/path/to/your/out/ CONTRACTS_DIR=/path/to/your/dataset/of/contracts/ node server.js
# You can open it on localhost:5177
```

Your `OUT_DIR` must be structured as follows:

```
/out
   /1
      /repo-name
         slither-stdout.txt
   /2
      /another-repo-name
         slither-stdout.txt
   /...
```

Your `CONTRACTS_DIR` must be structured as follows:

```
/contracts
   /1
      /repo-name
         /contracts
            ...
         ...
   /2
      /repo-name
         /contracts
            ...
         ...
   /...
```
