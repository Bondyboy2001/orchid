// Zig and Stan for the editor, which CodeMirror's languages lack: both are
// C-like enough (braces, `//` comments, keywords and types) for its C mode,
// given their own words. Loaded when a file in either is first opened.
import { StreamLanguage } from "@codemirror/language";
import { clike } from "@codemirror/legacy-modes/mode/clike";

/** The space-separated `list` as a clike word table: `{ word: true }`. */
function words(list: string): Record<string, boolean> {
  const names = list.split(/\s+/).filter(Boolean);
  return Object.fromEntries(names.map((name) => [name, true]));
}

export const zig = () =>
  StreamLanguage.define(
    clike({
      name: "zig",
      keywords: words(`
        addrspace align allowzero and anyframe anytype asm break callconv catch comptime const continue
        defer else enum errdefer error export extern fn for if inline linksection noalias noinline
        nosuspend opaque or orelse packed pub resume return struct suspend switch test threadlocal try
        union unreachable usingnamespace var volatile while`),
      types: words(`
        i8 u8 i16 u16 i32 u32 i64 u64 i128 u128 isize usize c_char c_short c_ushort c_int c_uint c_long
        c_ulong c_longlong c_ulonglong c_longdouble f16 f32 f64 f80 f128 bool anyopaque void noreturn
        type anyerror comptime_int comptime_float`),
      atoms: words("true false null undefined"),
      blockKeywords: words("fn if else for while switch struct enum union test comptime"),
      builtin: {},
      hooks: {
        // @import, @intCast…: builtins.
        "@": (stream: { eatWhile: (r: RegExp) => boolean }) => {
          stream.eatWhile(/[\w]/);
          return "builtin";
        },
      },
      multiLineStrings: false,
    }),
  );

export const stan = () =>
  StreamLanguage.define(
    clike({
      name: "stan",
      keywords: words(`
        functions data transformed parameters model generated quantities for in while if else return
        break continue print reject fatal_error target profile lower upper offset multiplier`),
      types: words(`
        int real complex vector row_vector matrix complex_vector complex_row_vector complex_matrix array
        simplex unit_vector sum_to_zero_vector ordered positive_ordered cholesky_factor_corr
        cholesky_factor_cov corr_matrix cov_matrix tuple void`),
      atoms: words(`
        pi e sqrt2 log2 log10 not_a_number positive_infinity negative_infinity machine_precision`),
      blockKeywords: words("functions data parameters model generated quantities for while if else"),
      builtin: words(`
        normal lognormal cauchy student_t exponential gamma inv_gamma beta uniform bernoulli
        bernoulli_logit binomial poisson poisson_log neg_binomial neg_binomial_2 multi_normal
        multi_normal_cholesky lkj_corr lkj_corr_cholesky dirichlet categorical weibull logistic
        double_exponential chi_square inv_chi_square scaled_inv_chi_square exp_mod_normal skew_normal
        von_mises pareto gumbel frechet rayleigh wishart inv_wishart std_normal`),
      hooks: {
        // `y ~ normal(…)`: the sampling statement.
        "~": () => "operator",
        "#": (stream: { skipToEnd: () => void }) => {
          stream.skipToEnd();
          return "comment";
        },
      },
    }),
  );
