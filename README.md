# ILP Processor Lab

**Live Demo:** [https://orangeb1ue.github.io/interactive-cs-labs-showcase/](https://orangeb1ue.github.io/interactive-cs-labs-showcase/)

A browser-based teaching simulator for exploring instruction-level parallelism cycle by cycle.

A store can finish execution without ever writing to memory. In the default Threshold loop, follow a mispredicted branch to see why the processor discards a store before it commits. Run a compatible integer program on either the speculative out-of-order model or a five-stage in-order pipeline. Timings describe these teaching models, not measured hardware performance.

## Preview

![Branch #13 squashing wrong-path store #14 at cycle 34](docs/cycle-34.png)

*Default **Threshold loop** at **cycle 34**: after clicking **Next misprediction** twice and selecting branch `#13` (`beq $4,$0,skip`), the mispredicted branch resolves taken and squashes wrong-path store `#14` (`sw $3,16($2)`) before it can commit.*

![Operand dependency at cycle 5: #2 addi waiting for #1 mul](docs/cycle-5.png)

*Default **Threshold loop** at **cycle 5**: instruction `#2` (`addi $3,$3,1`) is waiting on producer `#1` (`mul $3,$1,$7`).*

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
