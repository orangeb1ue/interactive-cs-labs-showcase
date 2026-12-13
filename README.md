# ILP Processor Lab

A browser-based teaching simulator for exploring instruction-level parallelism cycle by cycle.

A store can finish execution without ever writing to memory. In the default Threshold loop, follow a mispredicted branch to see why the processor discards a store before it commits. Run a compatible integer program on either the speculative out-of-order model or a five-stage in-order pipeline. Timings describe these teaching models, not measured hardware performance.

## Preview

<!-- ![Operand dependency at cycle 5](docs/cycle-5.png) -->
<!-- ![Wrong-path store squashed at cycle 34](docs/cycle-34.png) -->

Suggested captures from the default **Threshold loop**: select the waiting add at **cycle 5** for the producer/consumer view; from a fresh run, use **Next misprediction** twice and select the squashed store at **cycle 34** for branch recovery.

## Key Features

- Step, play, or scrub through recorded cycles; select an instruction or timeline cell to see its dependencies and scheduling decisions.
- Inspect reservation stations, the reorder buffer, result broadcasts, branch recovery, and memory updates for the selected cycle.
- Edit supported assembly and initial register or memory values, or start with a built-in sample.
- Compare two runs with different settings, such as issue width or common data bus width.
- For the speculative CPU, compare committed state with a sequential interpreter, including registers, memory, and the fault location.

## Quick Start

Use **Node.js 24 LTS** and npm.

```sh
npm ci
npm run dev
```

Open the local URL printed by Vite. Use `npm test` to run the test suite and `npm run build` to generate the static site in `dist/`. Use `npm run standalone` to generate `ILP-Lab.html` for offline use.

## Project Structure

```text
src/main.tsx           Application shell and playback controls
src/session.ts         Trace recording and replay cursor
src/arch/pipeline-ilp/ Simulator, reference interpreter, and visual workbench
src/arch/              Supporting architecture models
scripts/               Standalone HTML build
public/                Third-party notices copied into the static build
docs/                  Preview image locations
.github/workflows/     GitHub Pages deployment
```

## Attribution / License

The simulator illustrates standard computer architecture concepts, including scoreboarding, Tomasulo scheduling, and reorder-buffer retirement. It is a teaching model, not a reproduction of a commercial processor. No license is currently specified for this repository. See [third-party notices](public/THIRD_PARTY_NOTICES.txt) for bundled dependencies.
