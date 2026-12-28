import { beforeAll, expect, test } from "vitest";
import { preloadTextWasm } from "../wasm/textWasm";
import { argumentsFromSignature } from "./argumentValues";
import { callAt } from "./codeCompletion";

beforeAll(async () => { expect(await preloadTextWasm()).toBe(true); });

const params = [
  "a", "/", "flag: bool = False", "*args", "name: str = 'a,b'", "key: Literal['a', 'b'] = 'b'",
  "how: typing.Optional[Annotated[Literal['x', 'y'], 'doc']] = None", "num: Union[Literal[-2.3, 4], bool] | None",
  "sep: str = '\\n'", "nothing: str | None", "invalid-name", "**kwargs",
];
const calls = [
  "obj.merge(" + "item=[1,2,3], ".repeat(100) + "how=",
  "f(" + "1, ".repeat(200),
  "f(", "def f(", "class X(", "if (", "print(a == b, ", "a.b(c(1, 2), x=[3, 4], y= ",
  "outer().inner(foo=bar, ", "f(*args, ", "f(**opts, ", "f([", "f(a+b", "obj[0].run(",
  "f(a, b, c=1, d=2, e=", "f(a=3", "fn({'a': [1,2]}, ", "π(δ=", "a(\n  b = ",
];

test("signature and call scans agree with the editor fallback", () => {
  for (const p of [params, ["*", "π: bool"], [], ["s: Literal['a|b', 'a,b', 'c=d'] = 'c=d'"]]) {
    expect(argumentsFromSignature(p, true)).toEqual(argumentsFromSignature(p, false));
  }
  for (const code of calls) expect(callAt(code, code.length, 73, true), code).toEqual(callAt(code, code.length, 73, false));
});
