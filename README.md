# HEMC

**A tiny, quirky programming language with 2D tables, one-token swaps, delayed loops and a built-in browser GUI, all in a single JavaScript file with zero dependencies.**

```
var.01{0} [a]
var.02{1} [fib]
var.03{1} [n]

[[[ 0.5 .}
    prt.c[fibonacci {n} is {fib}]
    $[n(>=15)] { ... }
    s.fib.2 = [0]{s.a.1 + fib.2}
}= 1, 2, ... : s.n = 1, 2, ...
```

## Install

Requirements: [Node.js](https://nodejs.org) 16 or newer.

**Windows**

```bat
git clone https://github.com/<your-username>/hemc.git
cd hemc
install.bat
```

The installer copies `hemc.js` to `%USERPROFILE%\.hemc`, creates `HEMC.cmd` and adds that folder to your user `PATH`. Open a new terminal afterwards.

**macOS / Linux** (no installer needed)

```sh
node hemc.js i
```

## Usage

| Command | Description |
|---|---|
| `HEMC i` | Interactive mode (REPL) |
| `HEMC file.HMC` | Run a program and exit |
| `HEMC --version` | Print the version |

Inside the REPL:

```
> {5!}
120
> examples/fibonacci.HMC
> exit
```

Unfinished blocks continue on a `. ` prompt (`:cancel` discards them). `Ctrl+C` stops a running program. Variables persist between lines; running a file starts with fresh memory.

## Syntax reference

### Variables

| Syntax | Meaning |
|---|---|
| `var.01{0} [score]` | Declare variable ID 1 named `score` |
| `var.02{0} [number]` | Type hint: `number` or `string` |
| `{score}` `{score.1}` `{01}` | Read by name, name.ID or ID (write the leading zero) |
| `s.score = {score + 1}` | Assign (creates the variable if needed) |
| `s.score.1 = {10}` | Assign using name.ID |
| `s.B = [0]{A + B}` | Sliding window: `A` gets the old `B`, then `B` gets the sum |

Names may contain spaces (`fibonaci number`).

### Expressions

| Kind | Operators |
|---|---|
| Arithmetic | `+ - * / %`, `**` (power), `!` (factorial, 0 to 170) |
| Bitwise (32-bit) | `& \| ^ << >>` |
| Comparison | `== != >< > < >= <=` |
| Logic | `&& \|\|` (result is 1 or 0) |
| Literals | `42`, `3.14`, `"text"`, `[1, 2, 3]` |

`/` keeps decimals; table indexes are rounded down. Numbers are JavaScript doubles, so integers are exact up to 2^53.

Built-ins: `rand(a,b)` `abs(x)` `floor(x)` `num(s)` `str(x)` `lower(s)` `upper(s)` `len(list)` `push(list,v)` `at(list,i)` (1-based) `has(list,v)`.

### Tables

Tables are 2D and 1-based: `l` is the row, `b` is the column.

| Syntax | Meaning |
|---|---|
| `s.lst.01[l1. a, b, c l2. d, e, f] [B]` | Create a table with optional alias `B`. Bare words are text; use `{x}` for variables |
| `s.lst.01[l1. 128{0}]` | A row of 128 zeros |
| `{lst.01.b2.l1}` `{B.b{c}.l{r}}` | Read a cell |
| `s.B.b2.l1 = {5}` | Write a cell |
| `s.lst.01[b2.l1 ... b2.l2]` | Swap two cells (`b{x}.l{y}` also works) |
| `s.lst.01[l1 ... l2]` | Swap two rows |
| `s.lst.01[b1 ... b2]` | Swap two columns |

### Conditions

| Syntax | Runs the block when |
|---|---|
| `$[score(10)] { }` | score equals 10 |
| `$[score(><10)] { }` | score is not 10 |
| `$[score(>=0)] { }` | comparison holds (`> < >= <=`) |
| `$[x(>0) & y(<10)] { }` | both hold |
| `$[x + y > 3] { }` | any expression is true |
| `$lst.01[e] { }` | the table contains the value |
| `$lst.01.b2.l1(<0) { }` | the cell passes the test |

There is no `else`; use a second, opposite condition.

### Loops

| Syntax | Meaning |
|---|---|
| `[[[ ... }` | Loop forever (`...` here stands for your code) |
| `[[[ 0.5 .} ... }` | Loop with a 0.5 s pause between iterations |
| `[[[ i{1..8} ... }` | Count from 1 to 8 |
| `[[[ m in moves ... }` | Visit each item of a list or table |
| `}= 1, 2, ... : s.n = 1, 2, ...` | Automatic counter: `n` is 1, 2, 3... on each iteration |
| `...` (as a statement) | Break |
| `next` | Continue |

### Functions

```
fn.fact[n] {
    $[n(<=1)] { ret.{1} }
    ret.{n * run.fact[n - 1]}
}
prt.c[{run.fact[6]}]
```

Parameters and `var.` declarations are local. `s.x` updates a local, then a global, and otherwise creates a local. Tables are global. Lists are passed by reference. Recursion depth is limited to 400.

### Input and output

| Syntax | Meaning |
|---|---|
| `prt.c[Hello {name}]` | Print with interpolation |
| `$c.usr[start] { }` | Wait until the user types `start` |
| `$c.usr[move] { }` | Read a line such as `b5.l7 -> b5.l5` into `usr.from`, `usr.to` (also `usr.from.b`, `usr.from.l`, `usr.input`) |

`move` and `input` capture any line; every other word is a keyword to wait for. Use `// comment` for comments.

## GUI mode

Add `HMC.GUI.imp` to a program. HEMC starts a server on `127.0.0.1` and opens your browser. The window stays live until you press `Ctrl+C`.

| Syntax | Element |
|---|---|
| `Doc.bg(r, g, b)` | Background color |
| `.w.txt[Score: {score}] l.x(0)y(-10)` | Live text |
| `.btn(g)[Start] l.x(0)y(0)` | Button (label optional) |
| `.inp.01(w) l.x(-15)y(-15)` | Input box bound to `{inp.01}` |
| `Doc.img("cat.png") l.x(0)y(45)` | Image (local file or URL) |
| `$.mouse.evt(click[btn]) { }` | Click on any button |
| `$.mouse.evt(click[g]) { }` / `click[Start]` | Click by color or label |

Coordinates are Cartesian with `(0, 0)` at the screen center; one unit is 4 px. Colors: `w` white, `r` red, `g` green, `b` blue, `y` yellow, `o` orange.

Environment variables: `HEMC_PORT` fixes the port, `HEMC_NO_BROWSER=1` skips opening the browser.

## Examples

| File | Shows |
|---|---|
| `examples/fibonacci.HMC` | Delayed loop, counter rule, sliding window |
| `examples/guess_gui.HMC` | GUI, input and click events |
| `examples/chess_engine.HMC` | Tables, swaps, functions, negamax with alpha-beta |

The chess example is deliberately small: no castling, en passant, promotion or check detection. You win by capturing the king.

## Contributing

Issues and pull requests are welcome. The whole interpreter lives in `hemc.js`, so it is an easy codebase to learn from. Ideas: `else`, more built-ins, file I/O, a test suite.

## License

[MIT](LICENSE)
