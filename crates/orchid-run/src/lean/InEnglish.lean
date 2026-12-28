/-
Reads a Lean file in English, by fixed rules:
  `in-english <file> <out.json>`         (one-shot)
  `in-english --serve`                   (persistent JSON-lines worker on stdin/stdout)

Lean elaborates the file, and everything said comes from what it understood:
statements from their elaborated types, and a proof's steps from the goals
Lean recorded before and after each one. A tactic without a rule is shown as
it is written, with what it left to prove; nothing is guessed from its text.

It is written as a note: callouts for definitions, theorems and proofs, a
proof's steps as nested bullets, and formulas in TeX, made from Lean's own
terms. A term without a rule for its TeX is shown as Lean prints it, in code.
-/
import Lean.Elab.Frontend
import Lean.Util.CollectAxioms
import Lean.Meta.Eqns
open Lean Meta Elab

namespace InEnglish

/-! ## Text -/

def formula (s : String) : String := s!"\x01{s}\x01"

/-- Source on one line, collapsing runs of whitespace into single spaces. -/
def oneLine (s : String) : String :=
  (s.foldl (init := ("", false)) fun (out, needSpace) c =>
    if c.isWhitespace then (out, !out.isEmpty)
    else if needSpace then ((out.push ' ').push c, false)
    else (out.push c, false)).1

def quote (s : String) : String := s!"\x02{oneLine s}\x02"

def listed (word : String) : List String → String
  | [] => ""
  | [a] => a
  | [a, b] => s!"{a} {word} {b}"
  | more => ", ".intercalate more.dropLast ++ s!" {word} {more.getLast!}"

def capital (s : String) : String := s.capitalize

inductive Node where
  /-- `tone`: "", "heading", or "warning" (something isn't proven). -/
  | mk (text : String) (tone : String) (children : Array Node)
  deriving Inhabited

def say (text : String) (children : Array Node := #[]) : Node := .mk text "" children
def heading (text : String) (children : Array Node := #[]) : Node := .mk text "heading" children
def warn (text : String) : Node := .mk text "warning" #[]

/-! ## Formulas -/

/-- Convert a Unicode subscript digit (`₀`–`₉`) to its ASCII digit, if any. -/
def subDigit? (c : Char) : Option Char :=
  let v := c.val.toNat
  if 0x2080 <= v && v <= 0x2089 then some (Char.ofNat (v - 0x2080 + '0'.val.toNat)) else none

/-- A name in TeX: a letter as it is, a word upright, `n_1` or `n₁` with its index low. -/
def texName (s : String) : String :=
  let s := s.replace "✝" ""
  let (base, low) := match s.splitOn "_" with
    | [b, i] => if !b.isEmpty && !i.isEmpty && i.all Char.isDigit then (b, s!"_\{{i}}") else (s, "")
    | _ => (s, "")
  let primes := base.length - (base.dropEndWhile (· == '\'')).toString.length
  let word := (base.dropEnd primes).toString
  -- Also peel trailing Unicode subscript digits (`x₁`, `n₀'`) when no `_i` index was present.
  let (word, low) :=
    if low.isEmpty then
      let subSlice := (word.dropEndWhile (fun c => (subDigit? c).isSome)).toString
      if !subSlice.isEmpty && subSlice.length < word.length then
        let tail := (word.drop subSlice.length).toString
        let digits := tail.foldl (init := "") fun acc c => match subDigit? c with
          | some d => acc.push d
          | none => acc
        (subSlice, s!"_\{{digits}}")
      else (word, low)
    else (word, low)
  let word := if word.length == 1 then word else s!"\\operatorname\{{word.replace "_" "\\_"}}"
  word ++ low ++ String.ofList (List.replicate primes '\'')

def texText (s : String) : String :=
  let escaped := s.foldl (init := "") fun out c =>
    match c with
    | '{' | '}' | '$' | '&' | '#' | '%' | '_' => out.push '\\' |>.push c
    | _ => out.push c
  s!"\\text\{{escaped}}"

def wrap (outer inner : Nat) (s : String) : String := if inner < outer then s!"({s})" else s

/-- Infix operators: how tightly each binds, and its two sides. -/
def infixes : Std.HashMap Name (String × Nat × Nat × Nat) :=
  Std.HashMap.ofList [
    (``HAdd.hAdd, (" + ", 65, 65, 66)), (``HSub.hSub, (" - ", 65, 65, 66)),
    (``HMod.hMod, (" \\bmod ", 70, 71, 71)), (``HDiv.hDiv, (" / ", 70, 70, 71)),
    (``HAppend.hAppend, (" \\mathbin{+\\!\\!+} ", 65, 66, 65)),
    (``Eq, (" = ", 50, 51, 51)), (``Ne, (" \\neq ", 50, 51, 51)),
    (``LT.lt, (" < ", 50, 51, 51)), (``LE.le, (" \\le ", 50, 51, 51)),
    (``GT.gt, (" > ", 50, 51, 51)), (``GE.ge, (" \\ge ", 50, 51, 51)),
    (``Dvd.dvd, (" \\mid ", 50, 51, 51)), (``HasSubset.Subset, (" \\subseteq ", 50, 51, 51)),
    (``Union.union, (" \\cup ", 65, 65, 66)), (``Inter.inter, (" \\cap ", 70, 70, 71)),
    (``SDiff.sdiff, (" \\setminus ", 65, 65, 66)),
    (``And, (" \\land ", 35, 36, 35)), (``Or, (" \\lor ", 30, 31, 30)),
    (``Iff, (" \\iff ", 20, 21, 21)), (``List.cons, (" :: ", 67, 68, 67)),
    (``Function.comp, (" \\circ ", 90, 91, 90)),
    (``HSMul.hSMul, (" \\cdot ", 73, 73, 74))
  ]

def constants : Std.HashMap Name String :=
  Std.HashMap.ofList [
    (``Nat, "\\mathbb{N}"), (``Int, "\\mathbb{Z}"), (`Rat, "\\mathbb{Q}"),
    (`Real, "\\mathbb{R}"), (`Complex, "\\mathbb{C}"),
    (`NNReal, "\\mathbb{R}_{\\ge 0}"), (`ENNReal, "[0, \\infty]"),
    (``True, "\\top"), (``False, "\\bot"),
    (``EmptyCollection.emptyCollection, "\\varnothing"), (``List.nil, "[\\,]"),
    (`Real.pi, "\\pi"), (`Set.univ, "\\mathrm{univ}"),
    (`Bot.bot, "\\bot"), (`Top.top, "\\top")
  ]

/-- On sets, Mathlib's `∩`, `∪` and `⊆` are those of an order. -/
def setOp? : Name → Option (String × Nat × Nat)
  | ``Min.min => some (" \\cap ", 70, 71)
  | ``Max.max => some (" \\cup ", 65, 66)
  | ``LE.le => some (" \\subseteq ", 50, 51)
  | ``LT.lt => some (" \\subset ", 50, 51)
  | _ => none

/-- Collect a finite list literal `[a, b, c]` built from `List.cons` ending in `List.nil`. -/
partial def listItems? (e : Expr) (acc : Array Expr := #[]) : Option (Array Expr) :=
  match e.consumeMData.getAppFnArgs with
  | (``List.nil, _) => if acc.isEmpty then none else some acc
  | (``List.cons, #[_, head, tail]) => listItems? tail (acc.push head)
  | _ => none

/-- Collect a finite set literal `{a, b, c}` built from `Insert.insert` ending
in `Singleton.singleton` or `EmptyCollection.emptyCollection`. -/
partial def setItems? (e : Expr) (acc : Array Expr := #[]) : Option (Array Expr) :=
  let e := e.consumeMData
  let fn := e.getAppFn
  let args := e.getAppArgs
  match fn with
  | .const ``Singleton.singleton _ =>
    if let some x := args.back? then some (acc.push x) else none
  | .const ``EmptyCollection.emptyCollection _ =>
    if acc.isEmpty then none else some acc
  | .const ``Insert.insert _ =>
    if args.size >= 2 then
      setItems? args[args.size - 1]! (acc.push args[args.size - 2]!)
    else none
  | _ => none

/-- Format a scientific literal (`OfScientific.ofScientific m sign exp`), e.g. `0.5`. -/
def formatScientific (m : Nat) (neg : Bool) (exp : Nat) : String :=
  let digits := toString m
  if !neg then
    digits ++ String.ofList (List.replicate exp '0')
  else if exp == 0 then
    digits
  else if digits.length <= exp then
    "0." ++ String.ofList (List.replicate (exp - digits.length) '0') ++ digits
  else
    let split := digits.length - exp
    s!"{(digits.take split).toString}.{(digits.drop split).toString}"

/-- Extract `n` from `Fin n`, if `e` is a `Fin` type. -/
def finArg? (e : Expr) : Option Expr :=
  match e.consumeMData.getAppFnArgs with
  | (`Fin, #[n]) => some n
  | _ => none

/-- The `n` of `Fin n → K` for a number system `K`: a vector in `K^n`, not a function. -/
def coordinates? : Expr → Option Expr
  | .forallE _ d b _ =>
    if [``Int, `Rat, `Real, `Complex].any b.consumeMData.isConstOf then finArg? d else none
  | _ => none

/-- Whether `e` is a `Matrix …` type. -/
def isMatrixType (e : Expr) : Bool :=
  e.consumeMData.getAppFn.constName == `Matrix

/-- Whether an order on this type is that of sets: `≤` is `⊆`. -/
def isSetType (e : Expr) : Bool :=
  [`Set, `Finset, `Submodule].contains (e.consumeMData.getAppFn.constName)

/-- Extract a natural-number literal in any numeric type (`ℕ`, `ℤ`, `ℚ`, `ℝ`, …). -/
def natLit? (e : Expr) : Option Nat :=
  let e := e.consumeMData
  if let some n := e.nat? then some n
  else match e.getAppFn, e.getAppArgs with
  | .const ``OfNat.ofNat _, #[_, n, _] => n.nat?
  | .const ``Int.ofNat _, #[n] => n.nat?
  | _, _ => none

/-- Whether `e` is a compact multiplicative factor that reads naturally juxtaposed
(e.g. `k`, `k²`, `Aᵀ`, `B*`). -/
partial def isSimpleMulFactor (e : Expr) : Bool :=
  let e := e.consumeMData
  if e.isFVar then true
  else match e.getAppFn.constName with
  | ``HPow.hPow => e.getAppArgs.back?.isSome
  | `Matrix.transpose | `Matrix.conjTranspose => true
  | _ => false

/-- Whether `e` is a numeric literal (`0`, `1`, `2`, `-3`, `0.5`, …) in any type. -/
def isNumericLiteral (e : Expr) : Bool :=
  let e := e.consumeMData
  if e.nat?.isSome then true
  else match e with
  | .lit (.natVal _) => true
  | _ =>
    match e.getAppFn, e.getAppArgs with
    | .const ``OfNat.ofNat _, #[_, n, _] => n.nat?.isSome
    | .const ``Int.ofNat _, #[n] => n.nat?.isSome
    | .const ``Int.negSucc _, #[n] => n.nat?.isSome
    | .const ``OfScientific.ofScientific _, #[_, _, m, _, exp] => m.nat?.isSome && exp.nat?.isSome
    | .const ``Neg.neg _, #[_, _, x] =>
      let x := x.consumeMData
      if x.nat?.isSome then true
      else match x.getAppFn, x.getAppArgs with
      | .const ``OfNat.ofNat _, #[_, n, _] => n.nat?.isSome
      | _, _ => false
    | _, _ => false

/-- `e` in TeX, bracketed if it binds looser than `outer`. Fails on a term
that has no rule, for the whole formula to be shown as Lean prints it. -/
partial def tex (e : Expr) (outer : Nat := 0) : MetaM String := do
  let e := (← instantiateMVars e).consumeMData.headBeta
  let no {α} : MetaM α := throwError "no TeX"
  if let (``OfNat.ofNat, #[type, n, _]) := e.getAppFnArgs then
    if (n.rawNatLit? <|> n.nat?) == some 1 && isMatrixType type then return "I"
  if let some n := e.nat? then return toString n
  match e with
  | .lit (.natVal n) => return toString n
  | .lit (.strVal v) => return texText v.quote
  | .fvar id => return texName (← id.getUserName).toString
  | .sort u => return if u.isZero then "\\text{Prop}" else "\\text{Type}"
  | .lam n d b bi =>
    return ← withLocalDecl ((← getLCtx).getUnusedName n.eraseMacroScopes) bi d fun x => do
      return wrap outer 10 s!"{← tex x} \\mapsto {← tex (b.instantiate1 x) 10}"
  | .forallE n d b bi =>
    if !b.hasLooseBVars then
      if let some dim := coordinates? e then return wrap outer 75 s!"\{{← tex b 76}}^\{{← tex dim}}"
      return wrap outer 25 s!"{← tex d 26} \\to {← tex b 25}"
    return ← withLocalDecl ((← getLCtx).getUnusedName n.eraseMacroScopes) bi d fun x => do
      return wrap outer 10 s!"\\forall {← tex x} \\in {← tex d 51},\\ {← tex (b.instantiate1 x) 10}"
  | .const name _ =>
    if let some t := constants[name]? then return t
    let env ← getEnv
    if name.isInternalDetail || (← isMatcher name) || name.isAnonymous then no
    if env.isConstructor name && isClass env name.getPrefix then no
    return s!"\\operatorname\{{(← unresolveNameGlobal name).toString.replace "_" "\\_"}}"
  | _ => pure ()
  let fn := e.getAppFn
  let args := e.getAppArgs
  -- Numeric, list, and set literals work in any type (`ℤ`, `ℚ`, `ℝ`, `ℂ`, `Set`, `Finset`).
  if let .const name _ := fn then
    match name, args with
    | ``OfNat.ofNat, #[_, n, _] =>
      if let some k := n.nat? then return toString k
    | ``Int.ofNat, #[n] =>
      if let some k := n.nat? then return toString k
    | ``Int.negSucc, #[n] =>
      if let some k := n.nat? then return wrap outer 65 s!"-{k + 1}"
    | ``OfScientific.ofScientific, #[_, _, m, sign, exp] =>
      if let (some mVal, some expVal) := (m.nat?, exp.nat?) then
        let neg := sign.consumeMData.isConstOf ``Bool.true
        return formatScientific mVal neg expVal
    | ``List.cons, _ =>
      if let some elems := listItems? e then
        return s!"[{", ".intercalate (← elems.mapM (tex ·)).toList}]"
    | ``Insert.insert, _ | ``Singleton.singleton, _ =>
      if let some elems := setItems? e then
        return s!"\\\{{", ".intercalate (← elems.mapM (tex ·)).toList}\\}"
    | _, _ => pure ()
  let big (sign : String) (xs : Expr) (n : Name) (d b : Expr) (bi : BinderInfo) : MetaM String := do
    withLocalDecl ((← getLCtx).getUnusedName n.eraseMacroScopes) bi d fun x => do
      return wrap outer 67 s!"{sign}_\{{← tex x} \\in {← tex xs 51}} {← tex (b.instantiate1 x) 67}"
  -- Only what the source writes: not the implicit arguments.
  let info ← getFunInfoNArgs fn args.size
  if info.paramInfo.size < args.size then no
  let shown := (args.zip info.paramInfo).filterMap fun (a, i) => if i.binderInfo.isExplicit then some a else none
  if let .const name _ := fn then
    if shown.isEmpty && name != `Bot.bot then
      if let some t := constants[name]? then return t
    if let some type := args[0]? then
      let c := type.getAppFn.constName
      if name == `Bot.bot && c == `Submodule then return "\\{0\\}"
      if isSetType type then
        if let (some (op, prec, rr), #[a, b]) := (setOp? name, shown) then
          return wrap outer prec s!"{← tex a (if prec == 50 then 51 else prec)}{op}{← tex b rr}"
    -- Flip constant-on-left inequalities (`0 < n` → `n > 0`, `2 ≤ p` → `p ≥ 2`)
    -- since Lean desugars `n > 0` / `p ≥ 2` to `LT.lt 0 n` / `LE.le 2 p`.
    if name == ``LT.lt || name == ``LE.le then
      if let #[a, b] := shown then
        if isNumericLiteral a && !isNumericLiteral b then
          let flipped := if name == ``LT.lt then " > " else " \\ge "
          return wrap outer 50 s!"{← tex b 51}{flipped}{← tex a 51}"
    if shown.isEmpty then
      if let some t := constants[name]? then return t
    if let some (op, prec, l, rr) := infixes[name]? then
      if let #[a, b] := shown then return wrap outer prec s!"{← tex a l}{op}{← tex b rr}"
    match name, shown with
    | `Finset.sum, #[xs, .lam n d b bi] => return ← big "\\sum" xs n d b bi
    | `Finset.prod, #[xs, .lam n d b bi] => return ← big "\\prod" xs n d b bi
    | `setOf, #[.lam n d b bi] | `Set.ofPred, #[.lam n d b bi] =>
      return ← withLocalDecl ((← getLCtx).getUnusedName n.eraseMacroScopes) bi d fun x => do
        return s!"\\\{{← tex x} \\in {← tex d 51} \\mid {← tex (b.instantiate1 x)}\\}"
    -- A number in a larger number system is the same number.
    | ``Nat.cast, #[a] | ``Int.cast, #[a] | `Rat.cast, #[a] | `NNReal.toReal, #[a] => return ← tex a outer
    | `abs, #[a] => return s!"\\left|{← tex a}\\right|"
    | `Finset.card, #[a] => return s!"|{← tex a}|"
    | `Fintype.card, #[a] => return s!"|{← tex a}|"
    -- A linear map and the like, used as the function it is; a subspace, as its set.
    | `DFunLike.coe, #[f, x] => return s!"{← tex f 76}({← tex x})"
    | `DFunLike.coe, #[f] | `SetLike.coe, #[f] => return ← tex f outer
    | ``Function.comp, #[f, g, x] => return s!"({← tex f 91} \\circ {← tex g 90})({← tex x})"
    | `LinearMap.comp, #[f, g] => return wrap outer 90 s!"{← tex f 91} \\circ {← tex g 90}"
    | `Matrix, #[m, n, r] =>
      match finArg? m, finArg? n with
      | some m', some n' =>
        if m' == n' then return s!"M_\{{← tex m'}}({← tex r})"
        else return s!"M_\{{← tex m'} \\times {← tex n'}}({← tex r})"
      | _, _ => return s!"M_\{{← tex m} \\times {← tex n}}({← tex r})"
    | `Matrix.trace, #[a] => return s!"\\operatorname\{tr}({← tex a})"
    | `Matrix.det, #[a] => return s!"\\det({← tex a})"
    | `Matrix.transpose, #[a] => return wrap outer 75 s!"\{{← tex a 76}}^\{\\mathsf\{T}}"
    | `Matrix.conjTranspose, #[a] => return wrap outer 75 s!"\{{← tex a 76}}^\{*}"
    | `Matrix.diagonal, #[d] => return s!"\\operatorname\{diag}({← tex d})"
    | `Matrix.dotProduct, #[u, v] => return s!"\\langle {← tex u}, {← tex v} \\rangle"
    | `Matrix.mulVec, #[a, v] =>
      let (l, rr) := (← tex a 71, ← tex v 71)
      let sep := if l.length == 1 || l.endsWith "}" || l.endsWith ")" then "" else "\\,"
      return wrap outer 70 (l ++ sep ++ rr)
    | `Matrix.vecMul, #[v, a] =>
      let (l, rr) := (← tex v 71, ← tex a 71)
      let sep := if l.length == 1 || l.endsWith "}" || l.endsWith ")" then "" else "\\,"
      return wrap outer 70 (l ++ sep ++ rr)
    | `Module.finrank, #[_, v] => return s!"\\dim({← tex v})"
    -- A set used as a type, `↥s`: the set.
    | ``Subtype, #[.lam _ _ b _] =>
      if let (``Membership.mem, #[_, _, _, xs, .bvar 0]) := b.consumeMData.getAppFnArgs then
        if !xs.hasLooseBVars then return ← tex xs outer
    | `LinearMap.ker, #[f] => return s!"\\ker({← tex f})"
    | `LinearMap.range, #[f] => return s!"\\operatorname\{im}({← tex f})"
    | `Set.Icc, #[a, b] => return s!"[{← tex a}, {← tex b}]"
    | `Set.Ioo, #[a, b] => return s!"({← tex a}, {← tex b})"
    | `Set.Ico, #[a, b] => return s!"[{← tex a}, {← tex b})"
    | `Set.Ioc, #[a, b] => return s!"({← tex a}, {← tex b}]"
    | `Norm.norm, #[a] => return s!"\\left\\|{← tex a}\\right\\|"
    | `Inner.inner, #[a, b] => return s!"\\langle {← tex a}, {← tex b} \\rangle"
    | `Real.sqrt, #[a] => return s!"\\sqrt\{{← tex a}}"
    | `Real.exp, #[a] => return wrap outer 75 s!"e^\{{← tex a}}"
    | `Real.log, #[a] => return s!"\\log({← tex a})"
    | `Real.sin, #[a] => return s!"\\sin({← tex a})"
    | `Real.cos, #[a] => return s!"\\cos({← tex a})"
    | `Real.tan, #[a] => return s!"\\tan({← tex a})"
    | `Nat.factorial, #[a] => return wrap outer 75 s!"{← tex a 76}!"
    | `Nat.choose, #[n, k] => return s!"\\binom\{{← tex n}}\{{← tex k}}"
    | `Nat.gcd, #[a, b] => return s!"\\gcd({← tex a}, {← tex b})"
    | `HasCompl.compl, #[a] => return wrap outer 75 s!"\{{← tex a 76}}^\{c}"
    | `Set.image, #[f, s] => return s!"{← tex f 76}({← tex s})"
    | `Set.preimage, #[f, s] => return s!"\{{← tex f 76}}^\{-1}({← tex s})"
    | `Inv.inv, #[a] => return wrap outer 75 s!"\{{← tex a 76}}^\{-1}"
    | ``Nat.succ, #[a] => return wrap outer 65 s!"{← tex a 65} + 1"
    | ``HMul.hMul, #[a, b] =>
      let (l, rr) := (← tex a 70, ← tex b 71)
      -- 2k, 2k², 2(k + 1), and matrix products AB, BᵀAᵀ; keep 2 · 3 and n · n.
      let numClose := (natLit? a |>.getD 0) > 1 && (isSimpleMulFactor b || rr.startsWith "(")
      let matMul := (args[0]?.map isMatrixType).getD false
      let matClose := matMul && (isSimpleMulFactor a || l.startsWith "(") && (isSimpleMulFactor b || rr.startsWith "(")
      return wrap outer 70 (if numClose || matClose then l ++ rr else s!"{l} \\cdot {rr}")
    | ``HPow.hPow, #[a, b] => return wrap outer 75 s!"\{{← tex a 76}}^\{{← tex b}}"
    | ``Neg.neg, #[a] => return wrap outer 65 s!"-{← tex a 75}"
    | ``Not, #[a] =>
      -- Negated standard binary relations render with their negated symbols.
      let a' := (← instantiateMVars a).consumeMData
      let aFn := a'.getAppFn
      let aArgs := a'.getAppArgs
      if let .const relName _ := aFn then
        let aInfo ← getFunInfoNArgs aFn aArgs.size
        if aInfo.paramInfo.size >= aArgs.size then
          let aShown := (aArgs.zip aInfo.paramInfo).filterMap fun (x, pi) => if pi.binderInfo.isExplicit then some x else none
          match relName, aShown with
          | ``Membership.mem, #[xs, x] => return wrap outer 50 s!"{← tex x 51} \\notin {← tex xs 51}"
          | ``Eq, #[x, y] => return wrap outer 50 s!"{← tex x 51} \\neq {← tex y 51}"
          | ``Dvd.dvd, #[x, y] => return wrap outer 50 s!"{← tex x 51} \\nmid {← tex y 51}"
          | ``LT.lt, #[x, y] =>
            if !isSetType aArgs[0]! then return wrap outer 50 s!"{← tex x 51} \\nless {← tex y 51}"
          | ``LE.le, #[x, y] =>
            if !isSetType aArgs[0]! then return wrap outer 50 s!"{← tex x 51} \\nleq {← tex y 51}"
          | ``HasSubset.Subset, #[x, y] => return wrap outer 50 s!"{← tex x 51} \\nsubseteq {← tex y 51}"
          | _, _ => pure ()
      return wrap outer 40 s!"\\neg {← tex a 41}"
    | ``Membership.mem, #[xs, x] => return wrap outer 50 s!"{← tex x 51} \\in {← tex xs 51}"
    | ``Prod.mk, #[a, b] => return s!"({← tex a}, {← tex b})"
    | ``Prod, #[a, b] => return wrap outer 35 s!"{← tex a 36} \\times {← tex b 35}"
    | ``Exists, #[.lam n d b bi] =>
      return ← withLocalDecl ((← getLCtx).getUnusedName n.eraseMacroScopes) bi d fun x => do
        return wrap outer 10 s!"\\exists {← tex x} \\in {← tex d 51},\\ {← tex (b.instantiate1 x) 10}"
    | ``ite, #[c, a, b] =>
      return s!"\\begin\{cases} {← tex a} & \\text\{if } {← tex c} \\\\ {← tex b} & \\text\{otherwise} \\end\{cases}"
    | _, _ => pure ()
    -- A structure's or instance's own workings, `match`, and the like.
    let env ← getEnv
    if name.isInternalDetail || (← isMatcher name) || name.isAnonymous then no
    if env.isConstructor name && isClass env name.getPrefix then no
  let head ← match fn with
    | .const name _ => pure s!"\\operatorname\{{(← unresolveNameGlobal name).toString.replace "_" "\\_"}}"
    | .fvar id => pure (texName (← id.getUserName).toString)
    | _ => no
  if shown.isEmpty then return head
  return s!"{head}({", ".intercalate (← shown.mapM (tex ·)).toList})"

/-! ## Statements -/

/-- Approximate printed character width of a TeX formula, ignoring markup braces
and formatting wrappers (`\operatorname`, `\mathbb`, `\text`, …). -/
partial def texWidth (t : String) : Nat :=
  let rec go (cs : List Char) (acc : Nat) : Nat :=
    match cs with
    | [] => acc
    | '{' :: rest | '}' :: rest => go rest acc
    | '\\' :: rest =>
      let word := rest.takeWhile Char.isAlpha
      let after := rest.dropWhile Char.isAlpha
      if word.isEmpty then
        match after with
        | [] => acc
        | _ :: more => go more (acc + 1)
      else
        let name := String.ofList word
        let w :=
          if name == "operatorname" || name == "text" || name == "mathbb" || name == "mathcal" || name == "mathbf" || name == "mathrm" || name == "left" || name == "right" then 0
          else if name == "cdot" || name == "times" || name == "to" || name == "in" || name == "notin" || name == "le" || name == "ge" || name == "neq" || name == "mid" || name == "nmid" || name == "subseteq" || name == "cup" || name == "cap" || name == "setminus" then 2
          else 1
        go after (acc + w)
    | _ :: rest => go rest (acc + 1)
  go t.toList 0

/-- Just as Lean prints it. -/
def printed (e : Expr) : MetaM String := do
  return s!"\x02{oneLine ((← ppExpr (← instantiateMVars e)).pretty 1000000)}\x02"

def pp (e : Expr) : MetaM String := do
  try return formula (← tex e) catch _ => printed e

/-- Open a binder under a name nothing in scope has, so two variables are
never printed alike. -/
def opened (name : Name) (info : BinderInfo) (type : Expr) (k : Expr → MetaM α) : MetaM α := do
  let name := name.eraseMacroScopes
  let name := if name.isAnonymous || name.isInternal then `x else name
  withLocalDecl ((← getLCtx).getUnusedName name) info type k

/-- Variables of one type, introduced together. -/
structure Vars where
  /-- "", or what they are: "proposition", "type", "function", "predicate". -/
  noun : String
  /-- What follows the names in the formula: ` \in \mathbb{N}`. -/
  kind : String
  names : List String
  /-- The names and kind as Lean prints them, when they have no TeX. -/
  plain : Option String := none

def varOf (x : Expr) : MetaM Vars := do
  let type := (← instantiateMVars (← inferType x)).consumeMData
  let name ← tex x
  if type.isProp then return { noun := "proposition", kind := "", names := [name] }
  if type.isSort then return { noun := "type", kind := "", names := [name] }
  try
    match type.getAppFnArgs with
    | (`Finset, #[elem]) =>
      return { noun := "finite set", kind := s!" \\subseteq {← tex elem 51}", names := [name] }
    | (`Set, #[elem]) =>
      return { noun := "", kind := s!" \\subseteq {← tex elem 51}", names := [name] }
    | (`LinearMap, args) =>
      if args.size >= 8 && args[4]!.isAppOf `RingHom.id then
        return { noun := "linear map", kind := s!" : {← tex args[5]! 26} \\to {← tex args[6]! 25}", names := [name] }
    | _ => pure ()
    let shown ← tex type
    if type.isForall then
      if (coordinates? type).isSome then
        return { noun := "", kind := s!" \\in {shown}", names := [name] }
      let predicate := (← forallTelescope type fun _ b => pure b.isProp)
      return { noun := if predicate then "predicate" else "function", kind := s!" : {shown}", names := [name] }
    return { noun := "", kind := s!" \\in {shown}", names := [name] }
  catch _ => return { noun := "", kind := "", names := [name], plain := some (← printed type) }

def grouped (vars : Array Vars) : List Vars :=
  vars.foldl (init := #[]) (fun acc v => match acc.back? with
    | some w => if w.noun == v.noun && w.kind == v.kind && w.plain == v.plain
        then acc.pop.push { w with names := w.names ++ v.names } else acc.push v
    | none => acc.push v) |>.toList

def Vars.formula (v : Vars) : String :=
  let names := InEnglish.formula (", ".intercalate v.names ++ v.kind)
  match v.plain with
  | some type => s!"{names} in {type}"
  | none => names

def Vars.many (v : Vars) : Bool := v.names.length > 1
def Vars.plural (v : Vars) : String := if v.many then s!"{v.noun}s" else v.noun

/-- "every n ∈ ℕ", "all propositions p, q". -/
def everyVar (vars : Array Vars) : String :=
  let groups := grouped vars
  let named (v : Vars) := if v.noun.isEmpty then v.formula else s!"{v.plural} {v.formula}"
  (if groups.length > 1 || groups.any (·.many) then "all " else "every ") ++ listed "and" (groups.map named)

/-- "Let n ∈ ℕ and let p, q be propositions." -/
def letVars (vars : Array Vars) : String :=
  let one (v : Vars) := match v.noun with
    | "" | "function" => s!"let {v.formula}"
    | "predicate" => s!"let {v.formula} be {if v.many then "predicates" else "a predicate"}"
    | noun => s!"let {v.formula} be {if v.many then noun ++ "s" else "a " ++ noun}"
  capital (listed "and" ((grouped vars).map one)) ++ "."

/-- "k ∈ ℕ", "a proposition p". -/
def someVar (v : Vars) : String :=
  if v.noun.isEmpty then v.formula else if v.many then s!"{v.plural} {v.formula}" else s!"a {v.noun} {v.formula}"

/-- "no k ∈ ℕ", "no proposition p". -/
def noVar (v : Vars) : String :=
  if v.noun.isEmpty then s!"no {v.formula}" else s!"no {v.noun} {v.formula}"

/-- Standard mathematical unary predicates rendered in natural prose. -/
def unaryAdjective? : Name → Option String
  | `Nat.Prime | `Prime => some "prime"
  | `Even => some "even"
  | `Odd => some "odd"
  | `Function.Injective => some "injective"
  | `Function.Surjective => some "surjective"
  | `Function.Bijective => some "bijective"
  | `Continuous => some "continuous"
  | `Monotone => some "monotone"
  | `Antitone => some "antitone"
  | `StrictMono => some "strictly increasing"
  | `StrictAnti => some "strictly decreasing"
  | `Set.Finite => some "finite"
  | `Set.Infinite => some "infinite"
  | `Set.Nonempty => some "nonempty"
  | ``Decidable => some "decidable"
  | ``Nonempty => some "nonempty"
  | `Fintype | `Finite => some "finite"
  | `Field => some "a field"
  | `Ring => some "a ring"
  | `CommRing => some "a commutative ring"
  | `Group => some "a group"
  | `CommGroup | `AddCommGroup => some "an abelian group"
  | `TopologicalSpace => some "a topological space"
  | `MetricSpace => some "a metric space"
  | _ => none

/-- Standard mathematical binary predicates rendered in natural prose. -/
def binaryAdjective? : Name → Option String
  | `Nat.Coprime | `IsCoprime => some "coprime"
  | `Disjoint => some "disjoint"
  | _ => none

/-- Natural-English wording for well-known predicates, e.g. `$p$ is prime` (or negated). -/
def namedPredicate? (e : Expr) (neg : Bool := false) : MetaM (Option String) := do
  let fn := e.getAppFn
  let .const name _ := fn | return none
  let args := e.getAppArgs
  if let some adj := unaryAdjective? name then
    let info ← getFunInfoNArgs fn args.size
    if info.paramInfo.size >= args.size then
      let shown := (args.zip info.paramInfo).filterMap fun (a, i) => if i.binderInfo.isExplicit then some a else none
      if let #[x] := shown then
        return some s!"{← pp x} is {if neg then "not " else ""}{adj}"
  let over := match name with
    | `Module => "a module"
    | `FiniteDimensional => "finite-dimensional"
    | _ => ""
  if !over.isEmpty then
    if args.size >= 2 then return some s!"{← pp args[1]!} is {if neg then "not " else ""}{over} over {← pp args[0]!}"
  if let some adj := binaryAdjective? name then
    let info ← getFunInfoNArgs fn args.size
    if info.paramInfo.size >= args.size then
      let shown := (args.zip info.paramInfo).filterMap fun (a, i) => if i.binderInfo.isExplicit then some a else none
      if let #[a, b] := shown then
        return some s!"{← pp a} and {← pp b} are {if neg then "not " else ""}{adj}"
  return none

mutual

/-- A statement in English. What Lean's notation says plainly stays a formula. -/
partial def statement (e : Expr) : MetaM String := do
  let e := (← instantiateMVars e).consumeMData.headBeta
  match e.getAppFnArgs with
  | (``And, #[_, _]) => joined ``And "and" e
  | (``Or, #[_, _]) => joined ``Or "or" e
  | (``Iff, #[a, b]) => return s!"{← part a} if and only if {← part b}"
  | (``Not, #[a]) => negated a
  | (``True, #[]) => return "the trivial statement holds"
  | (``False, #[]) => return "we have a contradiction"
  | (``Exists, #[_, p]) => existence "there is" p
  | (`ExistsUnique, #[_, p]) => existence "there is exactly one" p
  | _ =>
    if e.isForall then universal e
    else if let some prose ← namedPredicate? e then return prose
    else pp e

partial def negated (a : Expr) : MetaM String := do
  -- Negated standard binary relations (`x ∉ s`, `a ≠ b`, `a ∤ b`, `A ⊈ B`) stay compact formulas.
  let a' := (← instantiateMVars a).consumeMData
  if let .const relName _ := a'.getAppFn then
    if relName == ``Membership.mem || relName == ``Eq || relName == ``Dvd.dvd || relName == ``LT.lt || relName == ``LE.le || relName == ``HasSubset.Subset then
      try return formula (← tex (mkApp (mkConst ``Not) a')) catch _ => pure ()
  -- Negated existential: "there is no x ∈ S such that …"
  if let (``Exists, #[_, p]) := a'.getAppFnArgs then
    if let .lam n d b _ := (← instantiateMVars p).consumeMData then
      if !(← isProp d) then
        return ← opened n .default d fun x => do
          return s!"there is {noVar (← varOf x)} such that {← statement (b.instantiate1 x)}"
  -- Negated named predicate: "$n$ is not even", "$p$ is not prime"
  if let some prose ← namedPredicate? a' (neg := true) then
    return prose
  let inner ← part a
  if inner.startsWith "(" then return s!"it is not the case that {inner}"
  try return formula s!"\\neg {← tex a 41}" catch _ => return s!"it is not the case that {inner}"

/-- A statement inside another, bracketed when it has words of its own that
could be read as part of the outer one. -/
partial def part (e : Expr) : MetaM String := do
  let text ← statement e
  let single (mark : String) := text.startsWith mark && text.endsWith mark && (text.splitOn mark).length == 3
  -- "$n$ is even" can't be misread either.
  let plain := match text.splitOn "\x01" with
    | ["", _, rest] => rest.startsWith " is "
    | _ => false
  return if single "\x01" || single "\x02" || plain then text else s!"({text})"

partial def joined (op : Name) (word : String) (e : Expr) : MetaM String := do
  let rec parts (e : Expr) : List Expr :=
    let e := e.consumeMData
    if e.isAppOfArity op 2 then e.appFn!.appArg! :: parts e.appArg! else [e]
  return listed word (← (parts e).mapM part)

partial def existence (start : String) (p : Expr) : MetaM String := do
  let .lam n d b _ := (← instantiateMVars p).consumeMData | return s!"{start} something satisfying {← pp p}"
  if ← isProp d then
    return ← opened n .default d fun x => do
      return s!"{← part d} and {← part (b.instantiate1 x)}"
  opened n .default d fun x => do
    return s!"{start} {someVar (← varOf x)} such that {← statement (b.instantiate1 x)}"

/-- `∀` and `→`, in the order they are written. -/
partial def universal (e : Expr) : MetaM String := do
  let rec go (e : Expr) (vars : Array Vars) (given : Array String) : MetaM String := do
    let e := (← instantiateMVars e).consumeMData
    let flush (rest : String) : String :=
      if !vars.isEmpty then s!"for {everyVar vars}, {rest}"
      else if !given.isEmpty then s!"if {listed "and" given.toList}, then {rest}" else rest
    let .forallE n d b info := e | return flush (← statement e)
    if ← isProp d then
      if b.consumeMData.isConstOf ``False then return flush (← negated d)
      if !vars.isEmpty then return flush (← go e #[] #[])
      opened n info d fun h => do go (b.instantiate1 h) #[] (given.push (← part d))
    else if info.isInstImplicit then
      if !vars.isEmpty then return flush (← go e #[] #[])
      let assumed ← match ← namedPredicate? d with
        | some prose => pure prose
        | none => pure s!"we have {← pp d}"
      opened n info d fun h => do go (b.instantiate1 h) #[] (given.push assumed)
    else
      if !given.isEmpty then return flush (← go e #[] #[])
      opened n info d fun x => do
        go (b.instantiate1 x) (vars.push (← varOf x)) #[]
  go e #[] #[]

end

/-- A theorem's statement, as a textbook sets it out: "Let n ∈ ℕ. Suppose …
Then …". -/
partial def sentence (e : Expr) : MetaM String := do
  let rec go (e : Expr) (vars : Array Vars) (given : Array (String × String)) (said : Array String) : MetaM String := do
    let e := (← instantiateMVars e).consumeMData
    let flush : Array String := if !vars.isEmpty then said.push (letVars vars)
      else if !given.isEmpty then said.push s!"Suppose that {match given with | #[(alone, _)] => alone | _ => listed "and" (given.toList.map fun (g : String × String) => g.2)}." else said
    let last : MetaM String := do
      let text ← statement e
      return " ".intercalate (flush.push (if flush.isEmpty then s!"{capital text}." else s!"Then {text}.")).toList
    let .forallE n d b info := e | last
    let proof ← isProp d
    if proof && b.consumeMData.isConstOf ``False then return ← last
    if proof || info.isInstImplicit then
      if !vars.isEmpty then return ← go e #[] #[] flush
      let (full, short) ←
        if proof then pure (← statement d, ← part d)
        else match ← namedPredicate? d with
          | some prose => pure (prose, prose)
          | none => let s ← pp d; pure (s, s)
      opened n info d fun h => do go (b.instantiate1 h) #[] (given.push (full, short)) said
    else
      if !given.isEmpty then return ← go e #[] #[] flush
      opened n info d fun x => do go (b.instantiate1 x) (vars.push (← varOf x)) #[] said
  go e #[] #[] #[]

/-! ## Goals -/

/-- What is in scope: indexed by `FVarId` and by sanitized user name, without
formatting unchanged hypotheses. `lctx`/`localInstances` let `news` fall back
to `printed` comparison only on the rare name-collision path. -/
structure Known where
  byId : Std.HashMap FVarId Expr := {}
  byName : Std.HashMap String (Array (FVarId × Expr)) := {}
  lctx : LocalContext := {}
  localInstances : LocalInstances := #[]

def goalContext (goal : MVarId) (k : MetaM α) : MetaM α := do
  let decl ← goal.getDecl
  let lctx := decl.lctx.sanitizeNames.run' { options := ← getOptions }
  withLCtx lctx decl.localInstances k

def known (goal : MVarId) : MetaM Known := goalContext goal do
  let lctx ← getLCtx
  let localInstances ← getLocalInstances
  let mut byId : Std.HashMap FVarId Expr := {}
  let mut byName : Std.HashMap String (Array (FVarId × Expr)) := {}
  for d in lctx do
    if d.isImplementationDetail then continue
    let expr ← instantiateMVars d.type
    let name := d.userName.toString
    byId := byId.insert d.fvarId expr
    byName := byName.insert name ((byName.getD name #[]).push (d.fvarId, expr))
  return { byId, byName, lctx, localInstances }

def target (goal : MVarId) : MetaM String := goalContext goal do
  let type ← goal.getType
  if type.consumeMData.isConstOf ``False then return "a contradiction"
  return s!"that {← statement type}"

/-- A name Lean made up, which the source can't use. -/
def madeUp (name : String) : Bool := name.any (· == '✝') || name == "this"

/-- What `goal` has that `before` hadn't. `got`: it was worked out, not assumed. -/
def news (goal : MVarId) (before : Known) (got : Bool) : MetaM (List String) := goalContext goal do
  let lctx ← getLCtx
  let mut nowIds : Std.HashSet FVarId := {}
  for d in lctx do
    if !d.isImplementationDetail then nowIds := nowIds.insert d.fvarId
  let mut lines := #[]
  let mut vars := #[]
  let flush (vars : Array Vars) : Array String :=
    if vars.isEmpty then #[] else
      #[if got then s!"We get {listed "and" ((grouped vars).map someVar)}." else letVars vars]
  for d in lctx do
    if d.isImplementationDetail then continue
    let expr ← instantiateMVars d.type
    -- Fast path: same fvarId with identical type.
    if before.byId[d.fvarId]? == some expr then continue
    let name := d.userName.toString
    -- Lean may make a variable afresh, unchanged (`subst`, `cases`): not news.
    let mut refreshed := false
    if let some olds := before.byName[name]? then
      let mut nowPrinted? : Option String := none
      for (oldId, oldExpr) in olds do
        if nowIds.contains oldId then continue
        if oldExpr == expr then
          refreshed := true
          break
        let nowP ← match nowPrinted? with
          | some p => pure p
          | none =>
            let p ← printed expr
            nowPrinted? := some p
            pure p
        let oldP ← withLCtx before.lctx before.localInstances (printed oldExpr)
        if oldP == nowP then
          refreshed := true
          break
    if refreshed then continue
    if ← isProp d.type then
      let words ← statement d.type
      lines := lines ++ flush vars
      vars := #[]
      let label := if madeUp name then "" else s!" ({quote name})"
      let prose := label.isEmpty && (words.splitOn "\x01 is ").length > 1
      let have_ := if !got then "Suppose that" else if prose then "We know that" else "We have"
      lines := lines.push s!"{have_} {words}{label}."
    else if let some v := d.value? then
      let value ← pp v
      lines := lines ++ flush vars
      vars := #[]
      lines := lines.push s!"Let {quote name} be {value}."
    else
      vars := vars.push (← varOf d.toExpr)
  return (lines ++ flush vars).toList

/-! ## Proofs -/

/-- Where a piece of source is, and what kind it is. -/
abbrev Key := Nat × Nat × Name

def keyOf (stx : Syntax) : Option Key := do
  return ((← stx.getPos?).byteIdx, (← stx.getTailPos?).byteIdx, stx.getKind)

structure Trees where
  /-- Where the command stands: its namespace and what is open. -/
  command : Option ContextInfo := none
  tactics : Std.HashMap Key (Array (ContextInfo × TacticInfo)) := {}
  terms : Std.HashMap (Nat × Nat) (Array (ContextInfo × TermInfo)) := {}
  /-- Declaration binder positions and constant names, collected once. -/
  binders : Array (Nat × Name) := #[]

structure ProofState where
  /-- What was in scope where a goal came up, for goals not yet stated. -/
  from_ : Std.HashMap MVarId (Known × Bool) := {}
  /-- Goals the reader has been told of. -/
  told : Std.HashSet MVarId := {}
  /-- What was in scope around the proof being read. -/
  around : Known := {}
  /-- The induction hypotheses. -/
  hypotheses : Std.HashSet FVarId := {}

structure ProofContext where
  source : String
  trees : Trees
  /-- Inside a `calc`, a step's own rewriting is a note beside it. -/
  chains : Bool := true

abbrev ProofM := ReaderT ProofContext <| StateRefT ProofState IO

def sourceOf (stx : Syntax) : ProofM String := do
  let some a := stx.getPos? | return ""
  let some b := stx.getTailPos? | return ""
  return String.Pos.Raw.extract (← read).source a b

partial def hasSorry (stx : Syntax) : Bool :=
  match stx with
  | .atom _ v => v == "sorry" || v == "admit"
  | .node _ _ args => args.any hasSorry
  | _ => false

/-- The `by` blocks written inside `stx`, outermost only. -/
partial def blocksIn (stx : Syntax) : Array Syntax :=
  if stx.isOfKind ``Parser.Term.byTactic then #[stx] else stx.getArgs.flatMap blocksIn

/-- `stx`'s source, with `…` for each `by` block (explained on its own). -/
def shortSource (stx : Syntax) : ProofM String := do
  let some start := stx.getPos? | return ""
  let some stop := stx.getTailPos? | return ""
  let source := (← read).source
  let mut out := ""
  let mut at_ := start
  for block in blocksIn stx do
    let (some a, some b) := (block.getPos?, block.getTailPos?) | continue
    out := out ++ String.Pos.Raw.extract source at_ a ++ "…"
    at_ := b
  return quote (out ++ String.Pos.Raw.extract source at_ stop)

/-- The tactics of a sequence. -/
partial def tacticsOf (stx : Syntax) : Array Syntax :=
  if stx.isOfKind ``Parser.Tactic.tacticSeq || stx.isOfKind ``Parser.Tactic.tacticSeq1Indented
      || stx.isOfKind ``Parser.Tactic.tacticSeqBracketed || stx.isOfKind nullKind
      || stx.isOfKind ``Parser.Tactic.paren then
    stx.getArgs.flatMap tacticsOf
  else if stx.isAtom || stx.isMissing then #[] else #[stx]

partial def firstWord : Syntax → String
  | .atom _ v => v
  | .node _ _ args => args.foldl (fun w a => if w.isEmpty then firstWord a else w) ""
  | _ => ""

/-- What an identifier in the source turned out to be. -/
def meaning (stx : Syntax) : ProofM (Option (ContextInfo × TermInfo)) := do
  let some a := stx.getPos? | return none
  let some b := stx.getTailPos? | return none
  return ((← read).trees.terms.getD (a.byteIdx, b.byteIdx) #[])[0]?

/-- Lemmas known by a plain name. -/
def familiar : Std.HashMap Name String :=
  let kinds := [`Nat, `Int, `Rat, `Real, `Matrix, `Finset, `Set, .anonymous]
  let said := [
    (`add_mul, "distributivity"), (`mul_add, "distributivity"),
    (`right_distrib, "distributivity"), (`left_distrib, "distributivity"),
    (`add_comm, "commutativity"), (`mul_comm, "commutativity"),
    (`add_assoc, "associativity"), (`mul_assoc, "associativity"),
    (`add_zero, "adding zero"), (`zero_add, "adding zero"),
    (`sub_zero, "subtracting zero"), (`zero_sub, "negation"),
    (`mul_one, "multiplying by 1"), (`one_mul, "multiplying by 1"),
    (`mul_zero, "multiplying by 0"), (`zero_mul, "multiplying by 0"),
    (`sub_self, "subtracting a value from itself"),
    (`add_neg_cancel, "cancelling additive inverses"), (`neg_add_cancel, "cancelling additive inverses"),
    (`le_refl, "reflexivity"), (`le_trans, "transitivity"), (`lt_trans, "transitivity"),
    (`le_antisymm, "antisymmetry"), (`eq_comm, "symmetry of equality"),
    (`and_comm, "commutativity"), (`or_comm, "commutativity"), (`iff_comm, "symmetry"),
    (`not_not, "double negation"),
    (`trace_add, "linearity of the trace"), (`trace_sub, "linearity of the trace"),
    (`trace_smul, "linearity of the trace"), (`trace_neg, "linearity of the trace"),
    (`trace_mul_comm, "cyclicity of the trace"), (`trace_one, "the trace of the identity matrix"),
    (`trace_zero, "the trace of the zero matrix"), (`trace_transpose, "invariance of trace under transpose"),
    (`transpose_mul, "the transpose of a product"), (`transpose_add, "linearity of the transpose"),
    (`transpose_sub, "linearity of the transpose"), (`transpose_transpose, "taking the transpose twice"),
    (`transpose_one, "the transpose of the identity matrix"), (`det_mul, "multiplicativity of the determinant"),
    (`det_one, "the determinant of the identity matrix"), (`det_transpose, "invariance of determinant under transpose"),
    (`mulVec_mulVec, "associativity of matrix-vector multiplication"),
    (`mulVec_add, "linearity of matrix-vector multiplication"),
    (`mulVec_sub, "linearity of matrix-vector multiplication"),
    (`one_mulVec, "multiplying by the identity matrix"),
    (`zero_mulVec, "multiplying by the zero matrix"),
    (`sum_add_distrib, "linearity of summation"), (`sum_sub_distrib, "linearity of summation"),
    (`sum_const, "summing a constant"), (`smul_eq_mul, "scalar multiplication"),
    (`card_fin, "the cardinality of a finite index set")
  ]
  let extras := [
    (`Fintype.card_fin, "the cardinality of a finite index set"),
    (`Eq.trans, "transitivity"), (`Iff.trans, "transitivity"), (`LE.le.trans, "transitivity"),
    (`LT.lt.trans, "transitivity"), (`LE.le.trans_lt, "transitivity"), (`LT.lt.trans_le, "transitivity"),
    (`lt_of_le_of_lt, "transitivity"), (`lt_of_lt_of_le, "transitivity"),
    (`LE.le.antisymm, "antisymmetry"),
    (`MulZeroClass.zero_mul, "multiplying by 0"), (`MulZeroClass.mul_zero, "multiplying by 0"),
    (`sub_mul, "distributivity"), (`mul_sub, "distributivity"), (`add_smul, "distributivity"),
    (`sub_smul, "distributivity"), (`smul_add, "distributivity"), (`smul_sub, "distributivity"),
    (`mul_smul, "associativity"), (`smul_smul, "associativity"),
    (`map_add, "preservation of sums"), (`map_sub, "preservation of differences"),
    (`map_smul, "preservation of scalar multiples"), (`map_zero, "preservation of zero"),
    (`LinearMap.comp_apply, "the definition of composition"), (`Function.comp_apply, "the definition of composition"),
    (`Matrix.det_pow, "multiplicativity of the determinant"), (`Matrix.det_zero, "the determinant of the zero matrix")
  ]
  Std.HashMap.ofList (extras ++ kinds.flatMap fun k => said.map fun (n, w) => (k ++ n, w))

def library (env : Environment) (kind : Name) : Bool :=
  match env.getModuleIdxFor? kind with
  | some i =>
    let r := (env.header.moduleNames[i.toNat]!).getRoot
    r == `Init || r == `Lean || r == `Std || r == `Mathlib || r == `Batteries || r == `Aesop
  | none => false

/-- The plain name of a library lemma: a file may give its own lemma the same name. -/
def familiar? (env : Environment) (name : Name) : Option String :=
  if library env name then familiar[name]? else none

/-! ## Reasons: what a proof term rests on -/

/-- A hypothesis as the reader knows it: what it says if that's short, else its name. -/
def factOf (id : FVarId) : MetaM String := do
  let d ← id.getDecl
  let type := (← instantiateMVars d.type).consumeMData
  let name := d.userName.toString
  let named := if madeUp name then "the above" else quote name
  if type.isConstOf ``False || type.isConstOf ``True || type.isForall then return named
  if let some prose ← namedPredicate? type then return s!"the fact that {prose}"
  let text ← statement type
  let formulas := text.splitOn "\x01"
  if text.startsWith "\x01" && text.endsWith "\x01" && formulas.length == 3 && texWidth text < 26 then return text
  return named

/-- A name as the file would write it. -/
def shownName (name : Name) : MetaM String :=
  return ((← unresolveNameGlobal name).toString.dropPrefix "_root_.").toString

/-- Steps so small that only what they start from is worth saying. -/
def silent : Std.HashSet Name :=
  Std.HashSet.ofList [
    ``Eq.symm, ``Ne.symm, ``Iff.symm, ``Iff.mp, ``Iff.mpr, ``Eq.mp, ``Eq.mpr, ``id, ``congrArg, ``congrFun,
    ``False.elim, ``absurd, ``rfl, ``Eq.refl, ``Iff.refl, ``Iff.rfl, ``HEq.refl,
    `LT.lt.ne, `LT.lt.ne', `LT.lt.le, `LT.lt.gt, `LE.le.ge, `GT.gt.lt, `GE.ge.le, `Eq.le, `Eq.ge, `ne_of_gt, `ne_of_lt,
    ``Nat.ne_of_gt, ``Nat.ne_of_lt, ``Nat.le_of_lt
  ]

def explicitArgs (fn : Expr) (args : Array Expr) : MetaM (Option (Array Expr)) := do
  let info ← getFunInfoNArgs fn args.size
  if info.paramInfo.size < args.size then return none
  return some <| (args.zip info.paramInfo).filterMap fun (a, i) => if i.binderInfo.isExplicit then some a else none

/-- The hypotheses and lemmas a proof term is made from, in the order used.
None if it holds something they don't account for, to be shown as written. -/
partial def sources (induct : Std.HashSet FVarId) (e : Expr) : MetaM (Option (Array String)) := do
  let e := (← instantiateMVars e).consumeMData.headBeta
  if e.hasExprMVar || e.hasSorry then return none
  let gather (args : Array Expr) (start : Array String) : MetaM (Option (Array String)) := do
    let mut out := start
    for a in args do
      if !(← isProof a) then continue
      let some more ← sources induct a | return none
      for m in more do if !out.contains m then out := out.push m
    return some out
  match e with
  | .proj _ _ s => return ← if ← isProof s then sources induct s else pure none
  | _ => pure ()
  let args := e.getAppArgs
  match e.getAppFn with
  | .fvar id =>
    let some args ← explicitArgs e.getAppFn args | return none
    let fact ← if induct.contains id then pure "the induction hypothesis" else factOf id
    let given ← args.filterM fun a => return !(← isProof a)
    if given.isEmpty then return ← gather args #[fact]
    if madeUp (← id.getUserName).toString then return none
    gather args #[s!"{fact} applied to {listed "and" (← given.mapM pp).toList}"]
  | .const name _ =>
    let env ← getEnv
    if name.isInternalDetail || (← isMatcher name) then return none
    let some args ← explicitArgs e.getAppFn args | return none
    -- `⟨0, h⟩ : Nonempty …`: what it was built from isn't a proof.
    if env.isConstructor name && (← args.anyM fun a => return !(← isProof a)) then return none
    let quiet := silent.contains name || env.isConstructor name || (env.getProjectionFnInfo? name).isSome
    if !quiet then
      let shown := (familiar? env name).getD (quote (← shownName name))
      return ← gather args #[] >>= fun out? => return out?.map fun out => if out.contains shown then out else out.push shown
    let out ← gather args #[]
    -- `x.property`: it rests on something that isn't itself a proof.
    if out == some #[] && !([``rfl, ``Eq.refl, ``Iff.refl, ``Iff.rfl, ``HEq.refl].contains name || env.isConstructor name) then return none
    return out
  | _ => return none

/-- What `Exists.intro` was given, through nested ones, and the proof left over. -/
partial def witnesses (e : Expr) (out : Array Expr := #[]) : Array Expr × Expr :=
  match e.consumeMData.getAppFnArgs with
  | (``Exists.intro, #[_, _, w, h]) => witnesses h (out.push w)
  | _ => (out, e.consumeMData)

/-- Whether `e` is the last thing assumed or worked out, up to swapping its sides. -/
partial def isLatest (e : Expr) : MetaM Bool := do
  let e := e.consumeMData
  if e.isAppOf ``Eq.symm || e.isAppOf ``Ne.symm then return ← isLatest e.appArg!
  let .fvar id := e | return false
  let mut last := none
  for d in ← getLCtx do
    if !d.isImplementationDetail && !d.isAuxDecl && (← isProp d.type) then last := some d.fvarId
  return last == some id

/-- `h.1`, `h.2.1`: the hypothesis `h` it is a part of. -/
partial def partOf? (e : Expr) : Option FVarId :=
  let inside (h : Expr) := match h.consumeMData with
    | .fvar id => some id
    | h => partOf? h
  match e.consumeMData with
  | .proj ``And _ h => inside h
  | e => match e.getAppFnArgs with
    | (``And.left, #[_, _, h]) | (``And.right, #[_, _, h]) => inside h
    | _ => none

/-- Whether `e` proves its statement without any hypothesis. -/
def standsAlone (e : Expr) : MetaM Bool := do
  let e ← instantiateMVars e
  if e.hasExprMVar then return false
  for id in (collectFVars {} e).fvarIds do if ← isProp (← id.getType) then return false
  return true

/-- A fact against its negation: `absurd h h'`, `h' h`. -/
partial def clash? (e : Expr) : MetaM (Option (Expr × Expr)) := do
  let e := (← instantiateMVars e).consumeMData.headBeta
  match e.getAppFnArgs with
  | (``absurd, #[_, _, h, no]) => return some (h, no)
  | (``False.elim, #[_, h]) => clash? h
  | _ =>
    let .app no h := e | return none
    let type := (← instantiateMVars (← inferType no)).consumeMData
    if type.isAppOf ``Not || type.isAppOf ``Ne then return some (h, no) else return none

/-- "Taking the trace of both sides": what `congrArg f h` does. -/
def bothSides? (induct : Std.HashSet FVarId) (e : Expr) : MetaM (Option String) := do
  let e := (← instantiateMVars e).consumeMData.headBeta
  let done (start finish : String) (h : Expr) : MetaM (Option String) := do
    if ← isLatest h then return some s!"{start} both sides{finish}"
    let some facts ← sources induct h | return none
    return some s!"{start} both sides of {listed "and" facts.toList}{finish}"
  match e.getAppFnArgs with
  | (``congrArg, #[_, _, _, _, f, h]) =>
    let f := f.consumeMData.eta
    let known := match f.getAppFn.constName with
      | `Matrix.trace => "Taking the trace of"
      | `Matrix.det => "Taking the determinant of"
      | `Matrix.transpose => "Taking the transpose of"
      | `abs => "Taking the absolute value of"
      | `Norm.norm => "Taking the norm of"
      | `Real.log => "Taking the logarithm of"
      | `Real.exp => "Exponentiating"
      | _ => ""
    if !known.isEmpty && !f.isLambda then
      if let some args ← explicitArgs f.getAppFn f.getAppArgs then if args.isEmpty then return ← done known "" h
    if let .lam _ _ b _ := f then
      if b.isAppOf ``HPow.hPow && b.getAppNumArgs == 6 then
        if b.getAppArgs[4]! == .bvar 0 && natLit? b.getAppArgs[5]! == some 2 then return ← done "Squaring" "" h
    done s!"Applying {← pp f} to" "" h
  | (``congrFun, #[_, _, _, _, h, x]) => done "Evaluating" s!" at {← pp x}" h
  | _ => return none

/-- What is split or inducted on: a variable is set as one. -/
def majorOf (stx : Syntax) : ProofM String := do
  let shown ← shortSource stx
  match (← meaning stx) with
  | some (ctx, info) =>
    ctx.runMetaM info.lctx do
      try
        if !(← isProof info.expr) then return ← pp info.expr
        let fact ← if let .fvar id := info.expr then factOf id else pure shown
        if !fact.startsWith "\x02" then return fact
        let type := (← instantiateMVars (← inferType info.expr)).consumeMData
        let text ← statement type
        return if type.isAppOf ``Or && texWidth text < 40 then s!"the fact that {text}" else fact
      catch _ => return shown
  | none => return shown

/-- A lemma or term a tactic was given: a definition is called one. -/
def ruleName (stx : Syntax) : ProofM String := do
  let shown ← shortSource stx
  if stx.isIdent then
    if let some (ctx, info) ← meaning stx then
      if let .fvar id := info.expr then
        if (← get).hypotheses.contains id then return "the induction hypothesis"
        return ← ctx.runMetaM info.lctx do if ← isProof info.expr then factOf id else return shown
      if let some name := info.expr.getAppFn.constName? then
        if let some known := familiar? ctx.env name then return known
        if let some (.defnInfo _) := ctx.env.find? name then
          return s!"the definition of {← ctx.runMetaM info.lctx (return formula (← tex (mkConst name)))}"
  return shown

/-- The rules in a `[a, ← b]` list. What they leave shows which way each went. -/
partial def rulesOf (stx : Syntax) : ProofM (Array String) := do
  if stx.isOfKind ``Parser.Tactic.rwRule then
    let name ← ruleName stx[1]
    return #[name]
  if stx.isOfKind ``Parser.Tactic.simpLemma then
    let name ← ruleName stx[2]
    return #[name]
  if stx.isOfKind ``Parser.Tactic.simpErase || stx.isOfKind ``Parser.Tactic.location then return #[]
  stx.getArgs.flatMapM rulesOf

/-- The term after `using` in a tactic such as `simpa [...] using h`, if any. -/
partial def usingTerm? (stx : Syntax) : Option Syntax :=
  let args := stx.getArgs
  let rec scan (i : Nat) : Option Syntax :=
    if i + 1 < args.size then
      if firstWord args[i]! == "using" then some args[i + 1]!
      else scan (i + 1)
    else none
  scan 0 <|> args.findSome? usingTerm?

/-- The `tacticSeq` inside `suffices … by <seq>`, if any. -/
partial def sufficesBody? (stx : Syntax) : Option Syntax :=
  if stx.isOfKind ``Parser.Tactic.tacticSeq then some stx
  else stx.getArgs.findSome? sufficesBody?

/-- How a tactic works: said before what it leaves, and when it leaves nothing. -/
structure How where
  leading : String
  closing : String
  /-- What it adds was worked out, not assumed. -/
  got : Bool := true

/-- "Using …" for a tactic that proves things by itself. -/
def method (name : String) : How := { leading := s!"Using {name}", closing := s!"This follows by {name}." }

/-- Pure wording for tactics that don't inspect their arguments. -/
def staticHow : String → Option How
  | "intro" | "intros" | "rintro" => some { leading := "", closing := "", got := false }
  | "rfl" | "eq_refl" => some { leading := "By definition", closing := "This holds by definition." }
  | "omega" => some (method "integer arithmetic")
  | "decide" | "native_decide" => some (method "direct calculation")
  | "linarith" => some (method "linear arithmetic")
  | "nlinarith" => some (method "arithmetic on inequalities")
  | "ring" | "ring_nf" => some (method "algebra")
  | "abel" => some (method "abelian group algebra")
  | "group" => some (method "group algebra")
  | "module" => some (method "linear combinations")
  | "polyrith" => some (method "polynomial algebra")
  | "field_simp" => some (method "clearing denominators")
  | "norm_cast" | "push_cast" =>
    some { leading := "Simplifying", closing := "This holds directly." }
  | "positivity" => some (method "checking signs")
  | "bound" => some (method "bounds checking")
  | "gcongr" => some (method "monotonicity")
  | "continuity" => some (method "continuity")
  | "measurability" => some (method "measurability")
  | "fun_prop" => some (method "function properties")
  | "tauto" => some (method "logic")
  | "aesop" => some (method "an automatic search")
  | "grind" => some (method "automated reasoning")
  | "bv_decide" => some (method "bit-vector decision procedure")
  | "trivial" => some { leading := "", closing := "This is immediate." }
  | "assumption" => some { leading := "", closing := "We already have this." }
  | "contradiction" => some { leading := "", closing := "The assumptions contradict each other, so this case can't happen." }
  | "constructor" => some { leading := "Splitting this into its parts", closing := "This holds directly." }
  | "congr" | "congr!" => some { leading := "Comparing matching parts", closing := "Both sides match." }
  | "ext" | "funext" => some { leading := "Comparing pointwise", closing := "Both sides agree everywhere.", got := false }
  | "left" => some { leading := "For the first option", closing := "The first option holds." }
  | "right" => some { leading := "For the second option", closing := "The second option holds." }
  | "exfalso" => some { leading := "", closing := "" }
  | "by_contra" | "by_contra!" => some { leading := "", closing := "", got := false }
  | "contrapose" | "contrapose!" => some { leading := "Taking the contrapositive", closing := "This follows by contraposition.", got := false }
  | "by_cases" => some { leading := "Considering both cases", closing := "", got := false }
  | "split" => some { leading := "Splitting into cases", closing := "", got := false }
  | "fin_cases" => some { leading := "Checking every finite case", closing := "Every finite case holds.", got := false }
  | "interval_cases" => some { leading := "Checking each integer value", closing := "Every integer value works.", got := false }
  | "injection" | "injections" =>
    some { leading := "By injectivity of constructors", closing := "The constructors differ, so this case can't happen." }
  | "show" | "change" => some { leading := "By definition", closing := "This holds by definition." }
  | "push_neg" => some { leading := "Moving the “not” inwards", closing := "Moving the “not” inwards proves this." }
  | "symm" => some { leading := "Swapping the two sides", closing := "Swapping the two sides gives something we already have." }
  | "have" => some { leading := "", closing := "" }
  | "calc" => some { leading := "Step by step", closing := "Step by step:" }
  | _ => none

/-- "It remains to show" after `leading`, as one sentence. -/
def lowered (s : String) : String := s.decapitalize

/-- Combine the wording of `t1 <;> t2` when both sides have known rules. -/
def combineThen (h1 h2 : How) : How :=
  let lead1 :=
    if h1.leading.startsWith "From " then s!"Splitting {(h1.leading.drop 5).toString} into cases"
    else h1.leading
  let close2 :=
    if h2.closing.startsWith "This " then s!"each {(h2.closing.drop 5).toString}"
    else if h2.closing == "We already have this." then "each is already known."
    else if h2.closing.isEmpty then ""
    else s!"for each, {lowered h2.closing}"
  let leading :=
    if lead1.isEmpty then h2.leading
    else if h2.leading.isEmpty then lead1
    else s!"{lead1} and {lowered h2.leading}"
  let closing :=
    if close2.isEmpty then ""
    else if lead1.isEmpty then capital close2
    else s!"{lead1}, {close2}"
  { leading, closing, got := h1.got || h2.got }

/-- The term a `have` gives after `:=`, if any. -/
partial def valueOf? (stx : Syntax) : Option Syntax :=
  let args := stx.getArgs
  match args.findIdx? (·.isToken ":=") with
  | some i => args[i + 1]?
  | none => args.findSome? valueOf?

/-- Wording for a proof given as a term, from what Lean made of it; none to
show it as written. -/
def reasonOf (stx : Syntax) : ProofM (Option How) := do
  if stx.isOfKind ``Parser.Term.byTactic then return none
  let some (ctx, info) ← meaning stx | return none
  let induct := (← get).hypotheses
  let blocks := !(blocksIn stx).isEmpty
  ctx.runMetaM info.lctx do
    try
      let e := (← instantiateMVars info.expr).consumeMData
      if !(← isProof e) then return none
      if let some lead ← bothSides? induct e then
        return some { leading := lead, closing := s!"{lead} proves this." }
      if let some (h, no) ← clash? e then
        let refuted ← part (← inferType no)
        let claim ← inferType h
        if blocks || !(← standsAlone no) then
          -- "This" is the unnamed fact said just before.
          let unnamed ← (collectFVars {} h).fvarIds.anyM fun id => return madeUp (← id.getUserName).toString
          if unnamed && (← isLatest h) then return some { leading := "", closing := s!"This contradicts {refuted}." }
        else if !(← standsAlone h) then
          return some { leading := "", closing := s!"This is a contradiction, since {← part claim} is impossible." }
        return some { leading := "", closing := s!"We have both {← part claim} and {refuted}, a contradiction." }
      let (chosen, rest) := witnesses e
      let choosing := s!"Choosing {listed "and" (← chosen.mapM pp).toList}"
      -- What a `by` inside proves is told under the step.
      if blocks then return if chosen.isEmpty then none else some { leading := choosing, closing := s!"{choosing} works." }
      if let .fvar id := e then
        let name := (← id.getUserName).toString
        if madeUp name then return some { leading := "", closing := "We already have this." }
        if !induct.contains id then
          return some { leading := s!"From {← factOf id}", closing := s!"This is exactly {quote name}." }
      if let some id := partOf? e then
        let name := (← id.getUserName).toString
        if !madeUp name then return some { leading := s!"From {quote name}", closing := s!"This is part of {quote name}." }
      if (e.isAppOf ``Eq.symm || e.isAppOf ``Ne.symm) && (← isLatest e) then
        return some { leading := "Swapping the two sides", closing := "Swapping the two sides proves this." }
      let some facts ← sources induct rest | return none
      if facts.size > 4 then return none
      let from_ := listed "and" facts.toList
      if !chosen.isEmpty then
        return some { leading := choosing, closing := if facts.isEmpty then s!"{choosing} works." else s!"{choosing} works, by {from_}." }
      if facts.isEmpty then return some { leading := "By definition", closing := "This holds by definition." }
      return some { leading := s!"From {from_}", closing := s!"This follows from {from_}." }
    catch _ => return none

/-- The parts of `⟨?_, h, by …⟩` proved there and then by a term, each with why.
Those left to show, or shown by a `by`, are told as steps. None if a part's
reason can't be told. -/
partial def givenParts (induct : Std.HashSet FVarId) (stx : Syntax) (e : Expr) : MetaM (Option (Array String)) := do
  let rec go (parts : List Syntax) (type? : Option Expr) (e : Expr) : MetaM (Option (Array String)) := do
    let e := (← instantiateMVars e).consumeMData
    match parts, e.getAppFnArgs with
    | first :: more@(_ :: _), (``And.intro, #[a, b, ha, hb]) =>
      let some l ← go [first] a ha | return none
      let some r ← go more b hb | return none
      return some (l ++ r)
    | [part], fn =>
      if part.isOfKind ``Parser.Term.byTactic || part.isOfKind ``Parser.Term.syntheticHole || part.isOfKind ``Parser.Term.hole then
        return some #[]
      if part.isOfKind ``Parser.Term.anonymousCtor && fn.1 == ``And.intro then
        return ← go (part[1].getSepArgs.toList) none e
      if !(blocksIn part).isEmpty || e.hasExprMVar then return none
      let some type := type? | return none
      let (chosen, rest) := witnesses e
      let some facts ← sources induct rest | return none
      let names := (← chosen.mapM pp).toList
      let why := if names.isEmpty then facts.toList else s!"choosing {listed "and" names}" :: facts.toList
      return some #[s!"{← InEnglish.part type} by {if why.isEmpty then "definition" else listed "and" why}"]
    | _, _ => return none
  go stx[1].getSepArgs.toList none e

/-- `refine ⟨w, ?_, ?_⟩`: what it chose, and whether its parts are left to show. -/
def partsOf (stx : Syntax) : ProofM (Option How) := do
  if !stx.isOfKind ``Parser.Term.anonymousCtor then return none
  let some (ctx, info) ← meaning stx | return none
  let induct := (← get).hypotheses
  ctx.runMetaM info.lctx do
    try
      let (chosen, rest) := witnesses (← instantiateMVars info.expr)
      if chosen.isEmpty then
        let some given ← givenParts induct stx rest | return none
        let leading := if given.isEmpty then "" else s!"As {listed "and" given.toList}"
        return if rest.isAppOf ``And.intro then some { leading, closing := "Each part holds." } else none
      let choosing := s!"Choosing {listed "and" (← chosen.mapM pp).toList}"
      return some { leading := choosing, closing := s!"{choosing} works." }
    catch _ => return none

/-- The fixed wording of a tactic; none if it has no rule here. -/
partial def howOf (env : Environment) (stx : Syntax) : ProofM (Option How) := do
  -- `t1 <;> t2`: combine both sides' wordings when both are recognized.
  if stx.isOfKind ``Parser.Tactic.«tactic_<;>_» then
    let some h1 ← howOf env stx[0] | return none
    let some h2 ← howOf env stx[2] | return none
    return some (combineThen h1 h2)
  -- A tactic the file defines may reuse a word for something else.
  if !library env stx.getKind then return none
  let word := firstWord stx
  if word == "have" then
    if let some value := valueOf? stx then if let some h ← reasonOf value then return some h
  if let some h := staticHow word then return some h
  let usingRules : ProofM (Array String × String) := do
    let rules := (← rulesOf stx).foldl (fun out r => if out.contains r then out else out.push r) #[]
    let using_ := if rules.isEmpty then "" else s!" using {listed "and" rules.toList}"
    return (rules, using_)
  let rest : ProofM String := do
    let args := (stx.getArgs.extract 1 stx.getNumArgs).filter fun a =>
      (a.find? (·.isOfKind ``Parser.Tactic.inductionAlts)).isNone
    let parts ← (args.filter fun a => a.getPos?.isSome).mapM shortSource
    return " ".intercalate parts.toList
  match word with
  | "rw" | "rewrite" | "erw" | "simp_rw" =>
    let (rules, _) ← usingRules
    return some {
      leading := if rules.isEmpty then "Rewriting" else s!"Using {listed "and" rules.toList}"
      closing := if rules.isEmpty then "This holds after rewriting." else s!"This follows from {listed "and" rules.toList}."
    }
  | "rwa" =>
    let (_, using_) ← usingRules
    return some { leading := s!"Rewriting{using_}", closing := s!"Rewriting{using_}, this is something we already have." }
  | "simp" | "simp_all" | "dsimp" =>
    let (_, using_) ← usingRules
    return some { leading := s!"Simplifying{using_}", closing := s!"This follows by simplifying{using_}." }
  | "simpa" =>
    let (_, using_) ← usingRules
    match usingTerm? stx with
    | some u =>
      let target ← ruleName u
      return some { leading := s!"Simplifying{using_} with {target}", closing := s!"This follows by simplifying{using_} with {target}." }
    | none =>
      return some { leading := s!"Simplifying{using_}", closing := s!"This follows by simplifying{using_}." }
  | "norm_num" =>
    let (_, using_) ← usingRules
    return some { leading := s!"Calculating{using_}", closing := s!"This follows by calculation{using_}." }
  | "subst" =>
    let e ← if stx[1].getArgs.size == 1 then ruleName stx[1][0] else rest
    return some { leading := s!"Substituting {e}", closing := s!"Substituting {e} proves this." }
  | "exact" | "exact_mod_cast" =>
    let e ← rest
    if stx[1].isIdent then
      if let some (_, info) ← meaning stx[1] then
        if info.expr.isFVar && word == "exact" && !madeUp stx[1].getId.toString then
          return some { leading := "", closing := s!"This is exactly {e}." }
    if let some h ← reasonOf stx[1] then return some h
    return some { leading := s!"Using {e}", closing := s!"This follows from {e}." }
  | "apply" | "refine" | "refine'" =>
    if let some h ← partsOf stx[1] then return some h
    if let some h ← reasonOf stx[1] then
      if stx[1].isIdent then return some { h with leading := s!"Using {← ruleName stx[1]}" }
      return some { h with leading := s!"Using {← rest}" }
    let e ← rest
    return some { leading := s!"Using {e}", closing := s!"This follows from {e}." }
  | "specialize" =>
    let e ← rest
    return some { leading := s!"Specializing {e}", closing := s!"This follows by specializing {e}." }
  | "generalize" =>
    let e ← rest
    return some { leading := s!"Generalizing {e}", closing := "", got := false }
  | "trans" =>
    let e ← rest
    return some { leading := if e.isEmpty then "Using transitivity" else s!"Chaining through {e}", closing := "This follows by transitivity." }
  | "exists" | "use" =>
    let e := listed "and" (← stx[stx.getNumArgs - 1].getSepArgs.mapM majorOf).toList
    return some { leading := s!"Choosing {e}", closing := s!"Choosing {e} works." }
  | "unfold" | "delta" =>
    let e ← rest
    return some { leading := s!"Using the definition of {e}", closing := s!"This holds by the definition of {e}." }
  | "obtain" | "rcases" | "cases" =>
    let what := if word == "obtain" then stx[3][1] else stx[1]
    if what.getPos?.isNone then return none
    let what ← majorOf what
    return some { leading := s!"From {what}", closing := s!"No case of {what} is possible, so there is nothing to show." }
  | "induction" =>
    let what ← majorOf stx[1]
    return some { leading := s!"We use induction on {what}", closing := s!"By induction on {what}, there is nothing to show.", got := false }
  | _ => return none

/-- Run in the state after a tactic, or before it. -/
def after (ctx : ContextInfo) (info : TacticInfo) (k : MetaM α) : IO α :=
  { ctx with mctx := info.mctxAfter }.runMetaM {} k
def before (ctx : ContextInfo) (info : TacticInfo) (k : MetaM α) : IO α :=
  { ctx with mctx := info.mctxBefore }.runMetaM {} k

/-- "From p ∨ q" said of a case split. -/
def intoCases (leading : String) : String :=
  if leading.startsWith "From the fact " then s!"We split into cases, using {leading.drop 5}"
  else if leading.startsWith "From " then s!"We split {leading.drop 5} into cases" else leading

/-- A step that leaves several things to show. -/
def splits (stx : Syntax) (leading : String) (count : Nat) : String :=
  let word := firstWord stx
  if stx.isOfKind ``Parser.Tactic.«tactic_<;>_» then s!"{leading}, there are {count} things to show."
  else if word == "constructor" || word.startsWith "refine" && leading.isEmpty then "We show each part in turn."
  else if word == "by_cases" then "We consider two cases."
  else if word == "split" then "We split into cases."
  else if leading.isEmpty then s!"There are {count} things to show."
  else if leading.startsWith "From " then s!"{intoCases leading}."
  else if leading.startsWith "We use " then s!"{leading}."
  else s!"{leading}, there are {count} things to show."

def remains (leading : String) (goal : String) : String :=
  let rest := if goal == "a contradiction" then "it remains to find a contradiction" else s!"it remains to show {goal}"
  if leading.isEmpty then s!"{capital rest}." else s!"{leading}, {rest}."

/-- Split a binary relation `a = b`, `a ≤ b`, `a < b`, `a ∣ b`, `a ↔ b` into TeX parts
so `calc` chains render as a single aligned display block. -/
def calcRelParts (e : Expr) : MetaM (Option (String × String × String)) := do
  let e := (← instantiateMVars e).consumeMData
  let pair (rel : String) (a b : Expr) : MetaM (Option (String × String × String)) := do
    try return some (← tex a, rel, ← tex b) catch _ => return none
  match e.getAppFnArgs with
  | (``Eq, #[_, a, b]) => pair "=" a b
  | (``LE.le, #[_, _, a, b]) => pair "\\le" a b
  | (``LT.lt, #[_, _, a, b]) => pair "<" a b
  | (``GE.ge, #[_, _, a, b]) => pair "\\ge" a b
  | (``GT.gt, #[_, _, a, b]) => pair ">" a b
  | (``Dvd.dvd, #[_, _, a, b]) => pair "\\mid" a b
  | (``Iff, #[a, b]) => pair "\\iff" a b
  | _ => return none

/-- Escape plain text for LaTeX `\text{…}` / `\texttt{…}`. -/
def escapeTexText (s : String) : String :=
  s.foldl (init := "") fun out c =>
    match c with
    | '\\' => out ++ "\\textbackslash{}"
    | '{' | '}' | '%' | '&' | '#' | '_' | '$' => out.push '\\' |>.push c
    | '^' => out ++ "\\^{}"
    | '~' => out ++ "\\~{}"
    | _ => out.push c

/-- Render a short internal-marked justification string (`\x01` math, `\x02` code)
as a parenthesized LaTeX annotation for the right column of `\begin{aligned}`. -/
def calcNoteTex (s : String) : String := Id.run do
  let s := (s.trimAscii.toString.dropEndWhile (· == '.')).toString
  let s :=
    if s.startsWith "This follows by " then "by " ++ (s.drop 16).toString
    else if s.startsWith "This follows from " then "by " ++ (s.drop 18).toString
    else if s.startsWith "This holds by " then "by " ++ (s.drop 14).toString
    else if s.startsWith "This is exactly " then "by " ++ (s.drop 16).toString
    else if s.startsWith "This contradicts " then "contradicting " ++ (s.drop 17).toString
    else if s.startsWith "This is immediate" then "immediate"
    else lowered s
  if s.isEmpty then return ""
  let mut out := "\\text{("
  let mut buf := ""
  let mut mode : Char := '\x00'
  for c in s.toList do
    if mode == '\x00' then
      if c == '\x01' || c == '\x02' then
        if !buf.isEmpty then out := out ++ escapeTexText buf; buf := ""
        out := out ++ "}"
        mode := c
      else buf := buf.push c
    else if c == mode then
      if mode == '\x01' then out := out ++ buf
      else out := out ++ "\\texttt{" ++ escapeTexText buf ++ "}"
      buf := ""
      mode := '\x00'
      out := out ++ "\\text{"
    else buf := buf.push c
  if !buf.isEmpty then out := out ++ escapeTexText buf
  return s!" && {out})}"

/-- A chain `(lhs, relation, rhs, reason)` as one aligned display. -/
def alignedRows (rows : Array (String × String × String × String)) : Node := Id.run do
  let first := rows[0]!.1
  let long := texWidth first > 12
  let mut out : Array String := if long then #[s!"& {first}"] else #[]
  for i in [0:rows.size] do
    let (lhs, rel, rhs, note) := rows[i]!
    out := out.push <| if long then s!"&\\quad {rel} {rhs}{calcNoteTex note}"
      else s!"{if i == 0 then lhs else ""} &{rel} {rhs}{calcNoteTex note}"
  return say s!"\x03\\begin\{aligned}\n{" \\\\\n".intercalate out.toList}\n\\end\{aligned}\x03"

/-- The two sides, in TeX, of the equation a `rw` works on, before its first
rule and after each one, with what each rule is called. -/
def rewrites (stx : Syntax) : ProofM (Option (Array (String × String) × Array String)) := do
  let some seq := stx.getArgs.find? (·.isOfKind ``Parser.Tactic.rwRuleSeq) | return none
  -- Which hypothesis: none for the goal; anything but one name isn't followed.
  let place := stx.getArgs.back?.getD .missing
  let at_ ← if place.getPos?.isNone || place.isOfKind ``Parser.Tactic.rwRuleSeq then pure none
    else match (← sourceOf place).splitOn "at " with
      | [_, name] => pure (some name.trimAscii.toString)
      | _ => return none
  let sides (ctx : ContextInfo) (mctx : MetavarContext) (goal : MVarId) : IO (Option (String × String)) :=
    { ctx with mctx }.runMetaM {} <| goal.withContext do
      try
        let type ← match at_ with
          | none => goal.getType
          | some name =>
            let some d := (← getLCtx).findFromUserName? (.mkSimple name) | return none
            pure d.type
        let some (_, a, b) := (← instantiateMVars type).consumeMData.eq? | return none
        return some (← tex a, ← tex b)
      catch _ => return none
  let items := seq[1].getArgs
  let mut states := #[]
  let mut names := #[]
  for i in [0:items.size] do
    if i % 2 == 1 then continue
    let rule := items[i]!
    let some start := rule.getPos? | return none
    let some stop := (items[i + 1]?.bind (·.getTailPos?)) <|> rule.getTailPos? | return none
    let some (ctx, info) := ((← read).trees.tactics.getD (start.byteIdx, stop.byteIdx, nullKind) #[])[0]? | return none
    if states.isEmpty then
      let some goal := info.goalsBefore.head? | return none
      let some s ← sides ctx info.mctxBefore goal | return none
      states := states.push s
    -- A rule with conditions leaves those to show as well.
    let [goal] := info.goalsAfter | return none
    let some s ← sides ctx info.mctxAfter goal | return none
    states := states.push s
    names := names.push (← ruleName rule[1])
  return some (states, names)

/-- `rw` that proves an equation, as the chain of values it goes through. -/
def rewriteChain? (stx : Syntax) : ProofM (Option Node) := do
  let some (states, names) ← rewrites stx | return none
  let mut there := #[]
  let mut back := #[]
  for i in [0:names.size] do
    let (a, b) := states[i]!
    let (a', b') := states[i + 1]!
    let note := s!"This follows from {names[i]!}."
    if a != a' && b != b' then return none
    if a != a' then there := there.push ("", "=", a', note)
    if b != b' then back := back.push ("", "=", b, note)
  let (lhs, rhs) := states.back!
  let join := if lhs == rhs then #[] else #[("", "=", rhs, "")]
  let rows := there ++ join ++ back.reverse
  if rows.size < 2 then return none
  return some (alignedRows (rows.modify 0 fun (_, r) => (states[0]!.1, r)))

/-- Rules that a shown calculation makes plain by itself. -/
def plainRules : List String :=
  ["adding zero", "subtracting zero", "subtracting a value from itself", "multiplying by 1", "multiplying by 0",
    "the cardinality of a finite index set", "the trace of the identity matrix"]

/-- `rw … at h`: what each side of the equation comes to. -/
def rewriteSides? (stx : Syntax) : ProofM (Option String) := do
  let some (states, names) ← rewrites stx | return none
  if names.size < 2 then return none
  let (a, b) := states[0]!
  let (a', b') := states.back!
  let equals := (if a == a' then [] else [formula s!"{a} = {a'}"]) ++ (if b == b' then [] else [formula s!"{b} = {b'}"])
  if equals.isEmpty || equals.any (texWidth · >= 26) then return none
  let names := names.foldl (fun out r => if out.contains r then out else out.push r) #[]
  let telling := names.filter (!plainRules.contains ·)
  let by_ := if telling.isEmpty then names else telling
  return some s!"Since {listed "and" equals} by {listed "and" by_.toList}"

/-- Compress a short linear chain of intermediate rewrite/simplification steps
ending in a closing step into one concise justification sentence. -/
def summarizeLinear (children : Array Node) : Option String := Id.run do
  if children.isEmpty || children.size > 4 then return none
  for c in children do
    let ⟨_, tone, ch⟩ := c
    if tone != "" || !ch.isEmpty then return none
  if children.size == 1 then
    let ⟨only, _, _⟩ := children[0]!
    if only.startsWith "This " || only.startsWith "We already " || only.startsWith "No case " || only.startsWith "The assumptions " then
      return some only
    return none
  let mut parts : Array String := #[]
  for i in [0:children.size - 1] do
    let ⟨t, _, _⟩ := children[i]!
    let lead? :=
      match t.splitOn ", it remains to show " with
      | l :: _ :: _ => some l
      | _ =>
        match t.splitOn ", it remains to find " with
        | l :: _ :: _ => some l
        | _ => none
    let some l := lead? | return none
    parts := parts.push (if parts.isEmpty then l else lowered l)
  let ⟨last, _, _⟩ := children.back!
  if last.startsWith "This " || last.startsWith "We already " || last.startsWith "The assumptions " then
    parts := parts.push (lowered last)
    return some ("; ".intercalate parts.toList)
  return none

mutual

partial def sequence (stx : Syntax) : ProofM (Array Node) := do
  let mut nodes := #[]
  for t in tacticsOf stx do nodes := nodes ++ (← step t)
  return nodes

/-- The `by` blocks inside a step or term, each with what it proves. -/
partial def nested (stx : Syntax) : ProofM (Array Node) := do
  (blocksIn stx).flatMapM fun block => sequence block[1]

partial def step (stx : Syntax) : ProofM (Array Node) := do
  let trees := (← read).trees
  let runs := (keyOf stx).map (trees.tactics.getD · #[]) |>.getD #[]
  let some (ctx, info) := runs[0]?
    | return #[say s!"{← shortSource stx} — Lean recorded nothing for this step."]
  let some goal := info.goalsBefore.head? | return #[say (← shortSource stx)]
  let mut nodes := #[]
  -- `case x y =>` and `next x =>` only rename what is in scope, under a new
  -- goal: that one is stated, with the names the steps then use.
  let inner := stx.getArgs.back?.getD .missing
  let renames (s : Syntax) := s.isOfKind ``Parser.Tactic.case || firstWord s == "next"
  if stx.isOfKind ``Lean.cdot && ((tacticsOf inner)[0]?.map renames).getD false then
    return ← sequence inner
  if renames stx then
    if let some (_, first) := ((tacticsOf inner)[0]? >>= keyOf).bind (fun k => trees.tactics[k]?) >>= (·[0]?) then
      if let some g := first.goalsBefore.head? then
        modify fun s => { s with from_ := s.from_.insert g (s.from_.getD goal (s.around, false)), told := s.told.erase g }
    return ← sequence inner
  -- A goal the reader hasn't been told of: a case, or one part of several.
  if !(← get).told.contains goal then
    let (had, got) := (← get).from_.getD goal ((← get).around, false)
    let (facts, goalText) ← before ctx info do return (← news goal had got, ← target goal)
    if !facts.isEmpty then nodes := nodes.push (say (" ".intercalate facts))
    nodes := nodes.push (say (if goalText == "a contradiction" then "We look for a contradiction." else s!"We show {goalText}."))
    modify fun s => { s with told := s.told.insert goal }
  if stx.isOfKind ``Lean.cdot then
    let body ← sequence inner
    -- What it starts from, or else what it shows, with the rest under it.
    if let some (Node.mk text tone _) := nodes[0]? then return #[.mk text tone (nodes.extract 1 nodes.size ++ body)]
    return body
  let word := firstWord stx
  let gaveUp := word == "sorry" || word == "admit"
  if hasSorry stx && (blocksIn stx).isEmpty then
    let text ← if gaveUp then pure "Not proven: the file leaves this out."
      else pure s!"Not proven: {← shortSource stx}"
    nodes := nodes.push (warn text)
  if gaveUp then return nodes
  let new := info.goalsAfter.filter (!info.goalsBefore.contains ·)
  -- `suffices h : P by …`: explain cleanly as "By …, it suffices to show P."
  if word == "suffices" && runs.size == 1 && library ctx.env stx.getKind then
    if let [g] := new then
      let had ← before ctx info (known goal)
      modify fun s => { s with from_ := s.from_.insert g (had, false), told := s.told.insert g }
      let goalText ← after ctx info (target g)
      let showGoal := if goalText == "a contradiction" then "to find a contradiction" else s!"to show {goalText}"
      let around := (← get).around
      modify fun s => { s with around := had }
      let just ← match sufficesBody? stx with
        | some seq =>
          -- The proof of the implication starts from the goal the reader already knows.
          if let some first := (tacticsOf seq)[0]? then
            if let some (_, fInfo) := ((keyOf first).map (trees.tactics.getD · #[]) |>.getD #[])[0]? then
              if let some fg := fInfo.goalsBefore.head? then
                modify fun s => { s with told := s.told.insert fg }
          sequence seq
        | none => pure #[]
      modify fun s => { s with around }
      match just with
      | #[.mk only "" #[]] =>
        if only.startsWith "This follows by " then
          let byWhat := ((only.drop 16).dropEnd 1).toString
          return nodes.push (say s!"By {byWhat}, it suffices {showGoal}.")
        if only.startsWith "This follows from " then
          let fromWhat := ((only.drop 18).dropEnd 1).toString
          return nodes.push (say s!"Using {fromWhat}, it suffices {showGoal}.")
        return nodes.push (say s!"It suffices {showGoal}." just)
      | _ =>
        return nodes.push (say s!"It suffices {showGoal}." just)
  let how? ← if runs.size > 1 then pure none else howOf ctx.env stx
  let rewriting := how?.isSome && runs.size == 1 && (word == "rw" || word == "rewrite")
  -- Each case of a split assumes what it is the case of.
  let split := new.length > 1 && (word == "obtain" || word == "rcases" || word == "cases")
  let got := (how?.map (·.got) |>.getD true) && !split
  let hasSub := !new.isEmpty || !(blocksIn stx).isEmpty || word == "calc" || word == "induction" || word == "cases"
  -- Skip `known goal` on leaf closing tactics (`omega`, `rfl`, `ring`, `exact`, …).
  let had ← if hasSub then before ctx info (known goal) else pure {}
  for g in new do modify fun s => { s with from_ := s.from_.insert g (had, got) }
  let leading ← match how? with
    | some h => pure h.leading
    | none => pure s!"By {← shortSource stx}"
  let around := (← get).around
  modify fun s => { s with around := had }
  let cases ← alternatives stx
  let children ← if !cases.isEmpty then pure cases
    else if word == "calc" then calculation stx else nested stx
  modify fun s => { s with around }
  -- `all_goals` and the like work on goals besides the first.
  if info.goalsBefore.tail.any (!info.goalsAfter.contains ·) then
    let left := if info.goalsAfter.isEmpty then "proves them all" else s!"leaves {info.goalsAfter.length} to show"
    return nodes.push (say s!"{← shortSource stx}, on all {info.goalsBefore.length} things left to show, {left}." children)
  -- One step run on several goals: only what Lean says of the first is known.
  if runs.size > 1 then
    return nodes.push (say s!"{← shortSource stx}, applied to {runs.size} goals." children)
  match new with
  | [] =>
    if info.goalsAfter.contains goal then
      return nodes.push (say s!"{← shortSource stx} changes nothing." children)
    if !cases.isEmpty then return nodes.push (say s!"{intoCases leading}:" children)
    if rewriting && (← read).chains then
      if let some chain ← rewriteChain? stx then return nodes.push (say "Step by step:" #[chain])
    let closing ← match how? with
      | some h => if h.closing.isEmpty then pure s!"This follows by {← shortSource stx}." else pure h.closing
      | none => pure s!"This follows by {← shortSource stx}."
    if closing.startsWith "This contradicts " then
      let refuted := ((closing.drop 17).dropEnd 1).toString
      if let some (Node.mk shows "" #[]) := children[0]? then
        if shows == s!"We show that {refuted}." then
          if let #[_, Node.mk why "" #[]] := children then
            if why.startsWith "This follows " then
              return nodes.push (say s!"This contradicts {refuted}, which {(why.drop 5).toString}")
          return nodes.push (say closing (children.extract 1 children.size))
    return nodes.push (say closing children)
  | [g] =>
    modify fun s => { s with told := s.told.insert g }
    let hadTarget ← before ctx info (target goal)
    let (facts, goalText) ← after ctx info do return (← news g had got, ← target g)
    -- "We have P. We show that P.": said once.
    let children := match children[0]?, facts with
      | some (Node.mk shows "" #[]), [f] =>
        let claim := s!"We have {(shows.drop 13).dropEnd 1}"
        if shows.startsWith "We show that " && (f.startsWith s!"{claim} (" || f == s!"{claim}.") then children.extract 1 children.size else children
      | _, _ => children
    if goalText == hadTarget then
      -- Numbers are shown without their casts, so moving those changes nothing said.
      if facts.isEmpty && (word == "push_cast" || word == "norm_cast") then return nodes
      let leading ← if rewriting && facts.length == 1 then pure ((← rewriteSides? stx).getD leading) else pure leading
      if facts.isEmpty then return nodes.push (say s!"{leading}, the goal stays the same." children)
      let text := " ".intercalate facts
      return nodes.push (say (if leading.isEmpty then text else s!"{leading}, {lowered text}") children)
    if goalText == "a contradiction" && !got then
      if let some last := facts.getLast? then
        if last.startsWith "Suppose that " then
          let text := " ".intercalate (facts.dropLast ++ [s!"Suppose for contradiction that {last.drop 13}"])
          return nodes.push (say (if leading.isEmpty then text else s!"{leading}, {lowered text}") children)
    let text := match facts with
      | [] => remains leading goalText
      | f :: more => " ".intercalate
        ([if leading.isEmpty then f else s!"{leading}, {lowered f}"] ++ more ++ [remains "" goalText])
    return nodes.push (say text children)
  | _ =>
    return nodes.push (say (splits stx leading new.length) children)

/-- "Base case (n = 0)" and "Inductive step (n = k + 1)" for a natural number,
else Lean's name for the case. -/
partial def caseTitle (stx alt body : Syntax) (name : String) : ProofM String := do
  let trees := (← read).trees
  let plain := s!"**Case** {name}."
  let some (ctx, major) ← meaning stx[1] | return plain
  if !major.expr.isFVar || alt[0].getNumArgs != 1 then return plain
  let n? ← ctx.runMetaM major.lctx do
    let type ← instantiateMVars (← inferType major.expr)
    if type.isConstOf ``Nat then return some (← tex major.expr) else return none
  let some n := n? | return plain
  let lhs := alt[0][0]
  let ctor := (← sourceOf lhs[1]).trimAscii.toString
  let words := lhs[2].getArgs
  let induction := firstWord stx == "induction"
  if ctor == "zero" then return if induction then s!"**Base case** ({formula s!"{n} = 0"})." else s!"**Case** {formula s!"{n} = 0"}."
  if ctor != "succ" || words.isEmpty || !words[0]!.isOfKind ``binderIdent && !words[0]!.isIdent then return plain
  let k := texName (← sourceOf words[0]!)
  -- The case's own second name is its induction hypothesis.
  if induction then if let some h := words[1]? then
    if let some (_, first) := ((tacticsOf body)[0]? >>= keyOf).bind (fun k => trees.tactics[k]?) >>= (·[0]?) then
      if let some g := first.goalsBefore.head? then
        if let some d := (first.mctxBefore.findDecl? g).bind (·.lctx.findFromUserName? h.getId) then
          modify fun s => { s with hypotheses := s.hypotheses.insert d.fvarId }
  return if induction then s!"**Inductive step** ({formula s!"{n} = {k} + 1"})." else s!"**Case** {formula s!"{n} = {k} + 1"}."

/-- The cases of `induction … with` and `cases … with`. -/
partial def alternatives (stx : Syntax) : ProofM (Array Node) := do
  let mut nodes := #[]
  for alts in stx.getArgs.flatMap (fun a => #[a] ++ a.getArgs) do
    if !alts.isOfKind ``Parser.Tactic.inductionAlts then continue
    for alt in alts[2].getArgs do
      let names ← alt[0].getArgs.mapM fun lhs => do
        return quote (oneLine (← sourceOf lhs) |>.dropPrefix "|" |>.toString)
      let body := alt[1][1]
      let title ← caseTitle stx alt body (listed "or" names.toList)
      if body.isOfKind ``Parser.Tactic.tacticSeq then
        nodes := nodes.push (heading title (← sequence body))
      else nodes := nodes.push (heading title #[say (← shortSource alt)])
  return nodes

partial def calculation (stx : Syntax) : ProofM (Array Node) := do
  let rec steps (s : Syntax) : Array Syntax :=
    if s.isOfKind ``calcStep || s.isOfKind ``calcFirstStep then #[s] else s.getArgs.flatMap steps
  let mut fallback : Array Node := #[]
  let mut aligned : Option (Array (String × String × String × String)) := some #[]
  for s in steps stx do
    let (term, proof) := if s.isOfKind ``calcStep then (s[0], s[2]) else (s[0], s[1][1])
    let trees := (← read).trees
    let first := do (← trees.tactics[← keyOf (← (← (blocksIn proof)[0]?).getArgs[1]? >>= fun b => (tacticsOf b)[0]?)]?)[0]?
    let (shown, relParts) ← match ← meaning term, first with
      | some (ctx, info), _ =>
        ctx.runMetaM info.lctx do return (← statement info.expr, ← calcRelParts info.expr)
      | none, some (ctx, info) =>
        -- `_ = c`: the step is what its proof starts from.
        match info.goalsBefore.head? with
        | some g =>
          modify fun s => { s with told := s.told.insert g }
          before ctx info do
            let tgt ← target g
            let r ← goalContext g do calcRelParts (← g.getType)
            return ((tgt.dropPrefix "that ").toString, r)
        | none => pure (← shortSource term, none)
      | none, none => match ← meaning proof with
        | some (ctx, { lctx, expectedType? := some t, .. }) =>
          ctx.runMetaM lctx do return (← statement t, ← calcRelParts t)
        | _ => pure (← shortSource term, none)
    let children ← withReader ({ · with chains := false }) (nested proof)
    let children := match children[0]? with
      | some (Node.mk s "" #[]) =>
        if s == s!"We show that {shown}." then children.extract 1 children.size else children
      | _ => children
    let hasBy := !(blocksIn proof).isEmpty
    let because ← if proof.getPos?.isNone || hasBy then pure "" else do pure s!", by {← shortSource proof}"
    fallback := fallback.push (say s!"{capital shown}{because}." children)
    if let some rows := aligned then
      let note? : Option String :=
        if !hasBy then
          if because.startsWith ", " then some (because.drop 2).toString else some ""
        else summarizeLinear children
      match relParts, note? with
      | some (lhs, rel, rhs), some note =>
        aligned := some (rows.push (lhs, rel, rhs, note))
      | _, _ => aligned := none
  if let some rows := aligned then
    if !rows.isEmpty then return #[alignedRows rows]
  return fallback

end

/-! ## Declarations -/

structure Item where
  kind : String
  name : String
  statement : Array Node
  proof : Array Node := #[]

/-- Text as Markdown: its marks become `$…$`, code, a display and a block. -/
def markdown (text : String) : String :=
  (text.foldl (init := ("", '\x00')) fun (out, inside) c =>
    match c with
    | '\x01' => (out.push '$', if inside == c then '\x00' else c)
    | '\x02' => (out.push '`', if inside == c then '\x00' else c)
    | '\x03' => (out ++ (if inside == c then "\n$$" else "$$\n"), if inside == c then '\x00' else c)
    | '\x04' => (out ++ (if inside == c then "\n```" else "```lean\n"), if inside == c then '\x00' else c)
    | _ => (out.push c, inside)).1

/-- Long formulas and multi-line environments (`\begin{cases}`, …) read much
better as centered display math (`$$…$$`) than crammed inline. -/
def isDisplayTex (threshold : Nat) (t : String) : Bool :=
  (t.splitOn "\\begin{").length > 1 || texWidth t >= threshold

/-- Track outer parenthesis nesting in plain text (ignoring inline code spans)
so we never promote a formula out of the middle of a parenthesized clause. -/
def updateParens (depth : Int) (s : String) : Int :=
  (s.foldl (init := (depth, false)) fun (d, inCode) c =>
    if c == '\x02' then (d, !inCode)
    else if inCode then (d, inCode)
    else if c == '(' then (d + 1, false)
    else if c == ')' then (if d > 0 then d - 1 else 0, false)
    else (d, false)).1

/-- Promote top-level inline formulas (`\x01…\x01`) meeting `threshold` to display
math blocks (`\x03…\x03`), tidying surrounding prose ("We show that X." →
"We show:\n$$X$$", "We have X (`h`)." → "We have (`h`):\n$$X$$"). -/
def promoteDisplays (threshold : Nat) (text : String) : String :=
  let parts := text.splitOn "\x01"
  if parts.length < 3 then text
  else
    let rec go (out : String) (depth : Int) (rest : List String) : String :=
      match rest with
      | tex :: after :: more =>
        if depth == 0 && isDisplayTex threshold tex then
          let (label, after1) :=
            if after.startsWith " (\x02" then
              match (after.drop 3).toString.splitOn "\x02)" with
              | name :: tail => (s!" (\x02{name}\x02)", "\x02)".intercalate tail)
              | _ => ("", after)
            else ("", after)
          let after2 :=
            if after1.startsWith "." && !after1.startsWith "..." then
              (after1.drop 1).toString.trimAsciiStart.toString
            else if after1.startsWith ", by " then
              "By " ++ (after1.drop 5).toString
            else
              after1.trimAsciiStart.toString
          let before := out.trimAsciiEnd.toString
          let head :=
            if before.endsWith " that" then
              let stem := (before.dropEnd 5).toString.trimAsciiEnd.toString
              s!"{stem}{label}:"
            else if before.isEmpty then
              if label.isEmpty then "" else s!"{label.trimAsciiStart.toString}:"
            else if before == "," || before == ";" then
              if label.isEmpty then "" else s!"{label.trimAsciiStart.toString}:"
            else if before == "and" || before == "or" then
              if label.isEmpty then before else s!"{before}{label}:"
            else if before.endsWith ":" || before.endsWith "." || before.endsWith "\x03" || before.endsWith "\x04" then
              if label.isEmpty then before else s!"{before}{label}:"
            else if before.endsWith "," then
              let stem := (before.dropEnd 1).toString.trimAsciiEnd.toString
              if stem.isEmpty then (if label.isEmpty then "" else s!"{label.trimAsciiStart.toString}:")
              else s!"{stem}{label}:"
            else
              s!"{before}{label}:"
          let nextOut := s!"{head}\x03{tex}\x03{after2}"
          go nextOut (updateParens depth after2) more
        else
          go s!"{out}\x01{tex}\x01{after}" (updateParens depth after) more
      | [tail] => out ++ tail
      | [] => out
    match parts with
    | first :: rest => go first (updateParens 0 first) rest
    | [] => text

inductive Segment where
  | inline (text : String)
  | math (tex : String)
  | code (src : String)

/-- Split internal text into inline prose, display math (`\x03`), and fenced
code (`\x04`) segments. -/
def splitSegments (text : String) : Array Segment := Id.run do
  let mut out : Array Segment := #[]
  let mut cur := ""
  let mut mode : Char := '\x00'
  for c in text.toList do
    if mode == '\x00' then
      if c == '\x03' || c == '\x04' then
        let t := cur.trimAscii.toString
        if !t.isEmpty then out := out.push (.inline t)
        cur := ""
        mode := c
      else
        cur := cur.push c
    else if c == mode then
      if mode == '\x03' then out := out.push (.math cur)
      else out := out.push (.code cur)
      cur := ""
      mode := '\x00'
    else
      cur := cur.push c
  let t := cur.trimAscii.toString
  if !t.isEmpty then out := out.push (.inline t)
  return out

/-- Format one paragraph or bullet node into lines, separating every display math
or code block with blank lines and keeping list continuation indentation. -/
def formatNodeLines (indent cont : String) (text : String) (threshold : Nat := 36) : Array String := Id.run do
  let segs := splitSegments (promoteDisplays threshold text)
  let mut out : Array String := #[]
  let mut first := true
  for seg in segs do
    if !first then out := out.push ""
    let segLines : Array String := match seg with
      | .inline s => #[(markdown s)]
      | .math tex => #["$$"] ++ (tex.splitOn "\n").toArray ++ #["$$"]
      | .code src => #["```lean"] ++ (src.splitOn "\n").toArray ++ #["```"]
    for l in segLines do
      let pfx := if first then indent else cont
      first := false
      out := out.push (if l.isEmpty then "" else pfx ++ l)
  return out

/-- Ensure every `$$` display block and `---` divider has a single blank line
around it (within the surrounding block), with no duplicate or leading/trailing blanks. -/
def padMathBlanks (lines : Array String) : Array String := Id.run do
  let mut out : Array String := #[]
  let mut inMath := false
  let mut needBlank := false
  for l in lines do
    let trimmed := l.trimAscii.toString
    if trimmed.isEmpty then
      if !out.isEmpty && out.back? != some "" then out := out.push ""
      needBlank := false
      continue
    let isFence := trimmed == "$$" || trimmed == "- $$"
    if !inMath && isFence then
      if !out.isEmpty && out.back? != some "" then out := out.push ""
      out := out.push l
      inMath := true
      needBlank := false
    else if inMath && trimmed == "$$" then
      out := out.push l
      inMath := false
      needBlank := true
    else if !inMath && trimmed == "---" then
      if !out.isEmpty && out.back? != some "" then out := out.push ""
      out := out.push "---"
      needBlank := true
    else
      if needBlank && !out.isEmpty && out.back? != some "" then out := out.push ""
      needBlank := false
      out := out.push l
  while out.back? == some "" do out := out.pop
  return out

/-- Parse `"We have <body> (\x02<name>\x02)."` for formatting named claims cleanly. -/
def splitNamedClaim (text : String) : Option (String × String) :=
  if !text.startsWith "We have " || !text.endsWith "\x02)." then none
  else
    let inner := ((text.drop 8).dropEnd 3).toString
    let parts := inner.splitOn " (\x02"
    if parts.length < 2 then none
    else
      let name := parts.getLast!
      let body := " (\x02".intercalate parts.dropLast
      some (body, name)

/-- Whether a leaf step is a closing justification that can sit right beside
a preceding short `"We show that …."` sentence. -/
def isClosingSentence (s : String) : Bool :=
  s.startsWith "This holds " || s.startsWith "This follows " || s.startsWith "This is " || s.startsWith "We already "
    || (s.startsWith "Choosing " && (s.splitOn " works").length > 1)

/-- Format a proof with clean scannable bullet points, flat `---`-divided case
sections (saving 2 indent levels), uniform `**Claim**` blocks with centered `$$`
and compact italic justifications, single aligned `calc` chains, and capped
bullet nesting (max 2 levels) so narrow panes never collapse. -/
partial def proofLines (depth : Nat) (nodes : Array Node) : Array String := Id.run do
  let tab := String.ofList (List.replicate depth '\t')
  let pfx := tab ++ "- "
  let cont := tab ++ "  "
  let nextDepth := if depth == 0 then 1 else 1
  let mut out : Array String := #[]
  let pushBlock (out : Array String) (ls : Array String) (blankBefore : Bool := false) : Array String :=
    if ls.isEmpty then out
    else if out.isEmpty then ls
    else if blankBefore && out.back? != some "" then out ++ #[""] ++ ls
    else out ++ ls
  let mut i := 0
  while i < nodes.size do
    let n := nodes[i]!
    i := i + 1
    let ⟨text, tone, children⟩ := n
    if tone == "warning" then
      out := pushBlock out (formatNodeLines "" "" s!"**{text}**") (blankBefore := true)
      continue
    if tone == "heading" then
      let title := if text.endsWith "." then (text.dropEnd 1).toString else text
      if depth == 0 then
        if !out.isEmpty then out := out ++ #["", "---", ""]
        out := out ++ formatNodeLines "" "" title
        out := out ++ proofLines 0 children
      else
        out := pushBlock out (formatNodeLines pfx cont title)
        out := out ++ proofLines nextDepth children
      continue
    -- Top-level induction / case split intro whose children are `heading` cases:
    -- flat intro + `---` dividers + depth-0 bullets inside each case.
    if depth == 0 && !children.isEmpty && children.all (fun ⟨_, ct, _⟩ => ct == "heading") then
      let intro := if text.endsWith ":" then (text.dropEnd 1).toString ++ "." else text
      out := pushBlock out (formatNodeLines "" "" intro) (blankBefore := true)
      for c in children do
        let ⟨ctext, _, cch⟩ := c
        let title := if ctext.endsWith "." then (ctext.dropEnd 1).toString else ctext
        out := out ++ #["", "---", ""]
        out := out ++ formatNodeLines "" "" title
        out := out ++ proofLines 0 cch
      continue
    -- Aligned `calc` block: bullet with single `$$\begin{aligned}…\end{aligned}$$`.
    if text == "Step by step:" && children.size == 1 then
      let ⟨ctext, _, cch⟩ := children[0]!
      if cch.isEmpty && ctext.startsWith "\x03" then
        out := pushBlock out (formatNodeLines pfx cont s!"Step by step:{ctext}")
        continue
    -- Named `have` claim with a sub-proof: uniform bulleted **Claim** (`name`) + `$$`
    -- + compact italic justification (or 1-level sub-bullets for compound claims).
    if !children.isEmpty then
      if let some (body, name) := splitNamedClaim text then
        let singleFormula := body.startsWith "\x01" && body.endsWith "\x01" && (body.splitOn "\x01").length == 3
        let claimText :=
          if singleFormula then s!"**Claim** (\x02{name}\x02) {body}."
          else s!"**Claim** (\x02{name}\x02): {body}."
        out := pushBlock out (formatNodeLines pfx cont claimText (threshold := 22))
        if let some summary := summarizeLinear children then
          out := out ++ #["", cont ++ s!"*{markdown summary}*"]
        else
          out := out ++ proofLines nextDepth children
        continue
    -- Short `"We show that X."` followed immediately by a leaf closing step: one bullet.
    if children.isEmpty && text.startsWith "We show " && i < nodes.size then
      let ⟨ntext, ntone, nch⟩ := nodes[i]!
      if ntone == "" && nch.isEmpty && isClosingSentence ntext then
        let promoted := promoteDisplays 36 text
        if (promoted.splitOn "\x03").length == 1 then
          i := i + 1
          out := pushBlock out (formatNodeLines pfx cont s!"{text} {ntext}")
          continue
    -- Regular step bullet (with optional sub-steps capped at depth 1).
    if children.isEmpty then
      let threshold := if text.startsWith "We have " || text.startsWith "Suppose that " || (text.splitOn "Suppose that ").length > 1
        || (text.splitOn "Suppose for contradiction ").length > 1 then 26 else 36
      out := pushBlock out (formatNodeLines pfx cont text (threshold := threshold))
    else if children.size == 1 then
      let ⟨ctext, ctone, cch⟩ := children[0]!
      if ctone == "" && cch.isEmpty then
        let promoted := promoteDisplays 36 text
        if (promoted.splitOn "\x03").length == 1 && isClosingSentence ctext then
          out := pushBlock out (formatNodeLines pfx cont s!"{text} {ctext}")
        else
          out := pushBlock out (formatNodeLines pfx cont text)
          out := out ++ proofLines nextDepth children
      else
        out := pushBlock out (formatNodeLines pfx cont text)
        out := out ++ proofLines nextDepth children
    else
      out := pushBlock out (formatNodeLines pfx cont text)
      out := out ++ proofLines nextDepth children
  return out

/-- A step and what is under it, as a bullet (used for definition/inductive field lists). -/
partial def bullet (depth : Nat) (n : Node) : Array String :=
  let ⟨text, tone, children⟩ := n
  let text := if tone == "warning" then s!"**{text}**" else text
  let joined (text : String) (children : Array Node) := match children with
    | #[.mk only "" #[]] => (s!"{text} {only}", #[])
    | _ => (text, children)
  let (text, children) := match tone, children[0]? with
    | "heading", some (Node.mk first "" #[]) => joined s!"{text} {first}" (children.extract 1 children.size)
    | _, _ => joined text children
  let tab := String.ofList (List.replicate depth '\t')
  formatNodeLines (tab ++ "- ") (tab ++ "  ") text ++ children.flatMap (bullet (depth + 1))

def callout (kind title : String) (lines : Array String) : String :=
  let title := if title.isEmpty then "" else s!" {title}"
  "\n".intercalate <| s!"> [!{kind}]{title}" ::
    (lines.toList.flatMap (·.splitOn "\n")).map fun l => if l.isEmpty then ">" else s!"> {l}"

def labeledTitle (label name : String) : String :=
  if name.isEmpty then label else s!"{label} — **{name.replace "_" "\\_"}**"

/-- What is said of a definition or theorem: paragraphs, with bullets under. -/
def paragraphs (nodes : Array Node) (threshold : Nat := 22) : Array String :=
  nodes.flatMap fun (n : Node) =>
    let ⟨text, tone, children⟩ := n
    let body := if tone == "warning" then s!"**{text}**" else text
    formatNodeLines "" "" body (threshold := threshold) ++ children.flatMap (bullet 0) ++ #[""]

def trimEnd (lines : Array String) : Array String := if lines.back? == some "" then lines.pop else lines

def Item.markdown (i : Item) : String :=
  let said := padMathBlanks (trimEnd (paragraphs i.statement))
  let proof := if i.proof.isEmpty then "" else
    callout "proof" (if i.kind == "Example" then "Example" else "") (padMathBlanks (proofLines 0 i.proof))
  match i.kind with
  | "Lean" => "\n".intercalate said.toList
  | "Result" => callout "example" "Result" said
  | "Assumption" => callout "axiom" (labeledTitle "Axiom" i.name) said
  | kind =>
    if said.isEmpty then proof
    else if proof.isEmpty then callout kind.toLower (labeledTitle kind i.name) said
    else callout kind.toLower (labeledTitle kind i.name) (said ++ #["", proof])

/-- A name as the file would write it. -/
def shortName (name : Name) : MetaM String := return (← unresolveNameGlobal (privateToUserName name)).toString

/-- `f : A → B`, after what it needs given ("Let α be a type."). -/
partial def signature (name : Name) (type : Expr) : MetaM (String × String) := do
  let rec go (e : Expr) (vars : Array Vars) (given : Array String) (taken : Array String) : MetaM (String × String) := do
    let e := (← instantiateMVars e).consumeMData
    if let .forallE n d b info := e then
      return ← opened n info d fun x => do
        let rest := b.instantiate1 x
        if info.isInstImplicit then go rest vars (given.push (← pp d)) taken
        else if !info.isExplicit then go rest (vars.push (← varOf x)) given taken
        else
          let arg ← if b.hasLooseBVars then do pure s!"({← tex x} : {← tex d})" else tex d 26
          go rest vars given (taken.push arg)
    let shape := " \\to ".intercalate (taken.push (← tex e 25)).toList
    let before := (if vars.isEmpty then [] else [letVars vars]) ++
      (if given.isEmpty then [] else [s!"Suppose that {listed "and" given.toList}."])
    return (" ".intercalate (before ++ [""]), formula s!"{← tex (mkConst name)} : {shape}")
  go type #[] #[] #[]

/-- An equation as a line of a display: its two sides, then its variables. -/
partial def equation (e : Expr) : MetaM String := do
  let rec go (e : Expr) (vars : Array Vars) : MetaM String := do
    let e := (← instantiateMVars e).consumeMData
    if let .forallE n d b info := e then
      if ← isProp d then throwError "has a condition"
      return ← opened n info d fun x => do
        let v ← varOf x
        if v.plain.isSome then throwError "no TeX"
        go (b.instantiate1 x) (if v.noun == "type" then vars else vars.push v)
    let some (_, a, b) := e.eq? | throwError "not an equation"
    let where_ := if vars.isEmpty then "" else
      s!" && ({",\\ ".intercalate ((grouped vars).map fun v => ", ".intercalate v.names ++ v.kind)})"
    return s!"{← tex a} &= {← tex b}{where_}"
  go e #[]

def display (rows : Array String) : String :=
  let body := " \\\\\n".intercalate rows.toList
  s!"\x03\\begin\{aligned}\n{body}\n\\end\{aligned}\x03"

def definition (name : Name) (info : ConstantInfo) (source : String) : MetaM (Array Node) := do
  let asWritten := #[say s!"\x04{source}\x04"]
  let some (before, shape) ← try some <$> signature name info.type catch _ => pure none | return asWritten
  if info matches .opaqueInfo _ then
    return #[say s!"{before}Define {shape}. Lean keeps no equations for it."]
  -- Lean's own equations, one for each case; else the value as written.
  let eqns ← try pure ((← getEqnsFor? name).getD #[]) catch _ => pure #[]
  if eqns.size > 1 || (eqns.size == 1 && (← isRecursiveDefinition name)) then
    let types ← eqns.mapM fun e => return (← getConstInfo e).type
    try return #[say s!"{before}Define {shape} by", say (display (← types.mapM equation))]
    catch _ => return #[say s!"{before}Define {shape} by" (← types.mapM fun t => return say (← sentence t))]
  let some value := info.value? | return #[say s!"{before}Define {shape}."]
  lambdaTelescope value fun xs body => do
    let whole := mkAppN (mkConst name (info.levelParams.map mkLevelParam)) xs
    if (← inferType whole).isProp then
      return #[say s!"{before}{letVars (← xs.mapM varOf)} We say {← pp whole} when {← statement body}."]
    try return #[say s!"{before}Define {shape} by", say (display #[s!"{← tex whole} &= {← tex body}"])]
    catch _ => return asWritten

partial def inductiveType (name : Name) (info : InductiveVal) : MetaM (Array Node) := do
  let env ← getEnv
  -- "Let α be a type." and `Tree(α)`, with the parameters it is given.
  let subject (params : Array Expr) : MetaM (String × String) := do
    let mut vars := #[]
    for x in params do
      let d ← x.fvarId!.getDecl
      if d.binderInfo.isInstImplicit || (← isProp d.type) then continue
      vars := vars.push (← varOf x)
    let shown ← pp (mkAppN (mkConst name (info.levelParams.map mkLevelParam)) params)
    return (if vars.isEmpty then "" else s!"{letVars vars} ", shown)
  let label (n : Name) : String := formula (texName n.eraseMacroScopes.toString)
  if isStructure env name then
    let ctor := getStructureCtor env name
    return ← forallBoundedTelescope ctor.type info.numParams fun params type => do
      let (before, shown) ← subject params
      let rec fields (e : Expr) (out : Array Node) : MetaM (Array Node) := do
        let .forallE n d b bi := e.consumeMData | return out
        let line ← if ← isProp d then pure s!"{label n}: a proof that {← statement d}."
          else opened n bi d fun x => return s!"{someVar (← varOf x)}."
        withLocalDecl n bi d fun x => fields (b.instantiate1 x) (out.push (say line))
      let rows ← fields type #[]
      return #[say (if rows.isEmpty then s!"{before}{shown} has no parts." else s!"{before}{shown} consists of:") rows]
  if ← isPropFormerType info.type then
    let rows ← info.ctors.toArray.mapM fun c => do
      return say s!"{quote (c.replacePrefix name .anonymous).toString}: {← sentence (← getConstInfo c).type}"
    let shown := formula (← tex (mkConst name))
    return #[say (if rows.isEmpty then s!"The predicate {shown} never holds."
      else s!"The predicate {shown} holds exactly when these rules give it:") rows]
  let rows ← info.ctors.toArray.mapM fun c => do
    forallBoundedTelescope (← getConstInfo c).type info.numParams fun _ type => do
      let c := label (c.replacePrefix name .anonymous)
      forallTelescope type fun xs _ => do
        let args ← xs.filterM fun x => return (← x.fvarId!.getBinderInfo).isExplicit
        if args.isEmpty then return say s!"{c}."
        let types ← args.mapM fun x => do pp (← inferType x)
        return say s!"{c}, built from {listed "and" (types.toList.map (s!"an element of {·}"))}."
  let (before, shown) ← forallBoundedTelescope info.type info.numParams fun params _ => subject params
  return #[say (if rows.isEmpty then s!"{before}{shown} is a type with no elements."
    else s!"{before}{shown} is the type whose elements are:") rows]

/-- What a proof rests on beyond Lean's usual axioms. -/
def restsOn (name : Name) : MetaM (Bool × Array Name) := do
  let axioms ← collectAxioms name
  return (axioms.contains ``sorryAx,
    axioms.filter fun a => a != ``sorryAx && a != ``propext && a != ``Classical.choice && a != ``Quot.sound)

/-- The body a declaration's source gives after its statement. -/
partial def bodyOf (stx : Syntax) : Option Syntax :=
  if stx.isOfKind ``Parser.Command.declValSimple then some stx[1]
  else if stx.isOfKind ``Parser.Command.declValEqns || stx.isOfKind ``Parser.Command.whereStructInst then some stx
  else stx.getArgs.findSome? bodyOf

def proofOf (stx : Syntax) (goalKnown : Bool) : ProofM (Array Node) := do
  let some body := bodyOf stx | return #[]
  if body.isOfKind ``Parser.Term.byTactic then
    -- Its goal is the statement just read, so it isn't said again.
    if goalKnown then
      if let some t := (tacticsOf body[1])[0]? then
        if let some (_, info) := ((keyOf t).map ((← read).trees.tactics.getD · #[]) |>.getD #[])[0]? then
          if let some goal := info.goalsBefore.head? then
            modify fun s => { s with told := s.told.insert goal }
    return ← sequence body[1]
  if hasSorry body && (blocksIn body).isEmpty then return #[warn s!"Not proven: {← shortSource body}"]
  if body.isOfKind ``Lean.calc then return #[say "Step by step:" (← calculation body)]
  let given := say ((← reasonOf body).map (·.closing) |>.getD s!"This is proved directly by {← shortSource body}.")
  -- An `example` has no statement of its own above its proof.
  let shows ← if goalKnown then pure #[] else match ← meaning body with
    | some (ctx, info) => ctx.runMetaM info.lctx do
      try return #[say s!"We show that {← statement (← inferType info.expr)}."] catch _ => return #[]
    | none => pure #[]
  return shows ++ #[given] ++ (← nested body)

/-- The declarations of one command, in the order written. -/
def declared (ctx : ContextInfo) (range : Syntax.Range) (trees : Trees) : Array Name := Id.run do
  let mut found : Array (Nat × Name) := #[]
  for (start, name) in trees.binders do
    if !range.contains ⟨start⟩ then continue
    if found.any (·.2 == name) then continue
    match ctx.env.find? name with
    | some (.ctorInfo _) | some (.recInfo _) | some (.quotInfo _) | none => continue
    | _ => if (ctx.env.getProjectionFnInfo? name).isNone then found := found.push (start, name)
  return (found.qsort (·.1 < ·.1)).map (·.2)

/-- Commands that only set the scene. -/
def quiet : Std.HashSet Name :=
  Std.HashSet.ofList [
    ``Parser.Command.«open», ``Parser.Command.«namespace», ``Parser.Command.«section»,
    ``Parser.Command.«end», ``Parser.Command.«variable», ``Parser.Command.«universe»,
    ``Parser.Command.moduleDoc, ``Parser.Command.eoi, ``Parser.Command.«set_option»,
    ``Parser.Command.«import»
  ]

def collectInto (init : Trees) (tree : InfoTree) : Trees :=
  tree.foldInfo (init := init) fun ctx info acc =>
    match info with
    | .ofCommandInfo _ => { acc with command := acc.command <|> some ctx }
    | .ofTacticInfo i => match keyOf i.stx with
      | some key => { acc with tactics := acc.tactics.insert key ((acc.tactics.getD key #[]).push (ctx, i)) }
      | none => acc
    | .ofTermInfo i => match i.stx.getPos?, i.stx.getTailPos? with
      | some a, some b =>
        let key := (a.byteIdx, b.byteIdx)
        let binders :=
          if i.isBinder then
            match i.expr.getAppFn.constName? with
            | some name => acc.binders.push (a.byteIdx, name)
            | none => acc.binders
          else acc.binders
        { acc with terms := acc.terms.insert key ((acc.terms.getD key #[]).push (ctx, i)), binders }
      | _, _ => acc
    | _ => acc

def printOptions (o : Options) : Options :=
  o |>.set `pp.deepTerms true |>.set `pp.maxSteps 100000 |>.set `pp.proofs true

def items (source : String) (final : ContextInfo) (stx : Syntax) (trees : Trees)
    (messages : List String) : IO (Array Item) := do
  let written := match stx.getPos?, stx.getTailPos? with
    | some a, some b => String.Pos.Raw.extract source a b
    | _, _ => ""
  -- Names are written as they would be there, in its namespace.
  let final := match trees.command with
    | some ctx => { final with currNamespace := ctx.currNamespace, openDecls := ctx.openDecls }
    | none => final
  let meta_ {α} (k : MetaM α) : IO α := final.runMetaM {} k
  let proof (goalKnown : Bool) (stx : Syntax) : IO (Array Node) :=
    ((proofOf stx goalKnown).run { source, trees }).run' {}
  let as_ (name? : Option Name) : IO (Array Item) := do
    let some name := name?
      | -- An `example` has no name: its proof starts from its goal.
        if firstWord stx == "example" || !(stx.find? (·.isOfKind ``Parser.Command.«example»)).isNone then
          return #[{ kind := "Example", name := "", statement := #[], proof := ← proof false stx }]
        return #[{ kind := "Lean", name := "", statement := #[say s!"\x04{written}\x04"] }]
    let some info := final.env.find? name | return #[]
    let own := (stx.find? fun s => (s.isOfKind ``Parser.Command.declaration || s.isOfKind `lemma) && Id.run do
      let some r := s.getRange? | return false
      return trees.binders.any fun (a, n) => r.contains ⟨a⟩ && n == name).getD stx
    -- One MetaM run per declaration shares caches and skips `collectAxioms` on axioms/inductives.
    let (kind, shown, stmt, notes, isTheorem) ← meta_ do
      let shown ← shortName name
      if info matches .axiomInfo _ then
        return ("Assumption", shown, #[say (← sentence info.type), warn "Assumed, not proven."], #[], false)
      if let .inductInfo i := info then
        return ("Definition", shown, ← inductiveType name i, #[], false)
      let (unproven, others) ← restsOn name
      let ownHasSorry := hasSorry own
      let notes := (if unproven && !ownHasSorry then #[warn "This rests on something not proven (sorry)."] else #[])
        ++ (if others.isEmpty then #[] else
          #[warn s!"This rests on what the file assumes: {listed "and" (others.toList.map fun a => quote a.toString)}."])
      if ← isProp info.type then
        return ("Theorem", shown, #[say (← sentence info.type)], notes, true)
      let sorries := if unproven && ownHasSorry then #[warn "Part of this is missing (sorry)."] else #[]
      return ("Definition", shown, (← definition name info written) ++ sorries ++ notes, #[], false)
    if isTheorem then
      return #[{ kind, name := shown, statement := stmt, proof := notes ++ (← proof true own) }]
    return #[{ kind, name := shown, statement := stmt }]
  -- Mathlib's `lemma` is a command of its own.
  if (stx.find? fun s => s.isOfKind ``Parser.Command.declaration || s.isOfKind `lemma).isSome then
    match declared final (stx.getRange?.getD ⟨0, 0⟩) trees with
    | #[] => return ← as_ none
    | names => return ← names.flatMapM fun n => as_ (some n)
  if quiet.contains stx.getKind then return #[]
  let result := messages.map fun m => say (quote m)
  if firstWord stx == "#eval" then
    let text := (written.drop 5).toString
    return #[{ kind := "Result", name := "",
               statement := match messages with
                 | [m] => #[say s!"{quote text} gives {quote m}."]
                 | _ => #[say s!"{quote text} gives:" result.toArray] }]
  return #[{ kind := "Lean", name := "", statement := #[say s!"\x04{written}\x04"] ++ result.toArray }]

/-! ## Incremental & parallel elaboration + server cache -/

structure ImportStamp where
  path : System.FilePath
  mtime : IO.FS.SystemTime
  size : UInt64
  deriving BEq

structure HeaderCache where
  /-- Normalized import signature (independent of leading comments/blank lines). -/
  importsKey : String
  stamps : Array ImportStamp
  env : Environment
  headerFile : String := ""
  headerRaw : String := ""
  headerMsgs : MessageLog := {}

structure CmdSnap where
  startPos : String.Pos.Raw
  /-- Command source excluding leading whitespace/comments, so comment or
  blank-line edits above an error-free command still hit the cache. -/
  cmdText : String
  cmdState : Command.State
  errors : Array (Nat × String)
  rendered : Array String
  /-- Whether `rendered` was computed (or the command is quiet). Prevents
  reusing a snapshot whose translation was skipped after an error elsewhere. -/
  translated : Bool

structure CheckSnap where
  startPos : String.Pos.Raw
  cmdText : String
  cmdState : Command.State
  output : String
  hasError : Bool
  impure : Bool

structure WorkerCache where
  header? : Option HeaderCache := none
  file : String := ""
  snaps : Array CmdSnap := #[]
  checkFile : String := ""
  checkSnaps : Array CheckSnap := #[]

/-- Normalized signature of a file's module header, independent of comments and whitespace. -/
def headerKeyOf (header : TSyntax ``Parser.Module.header) : String :=
  let imps := (Elab.headerToImports header).map fun i =>
    s!"{i.module}:{i.isExported}:{i.isMeta}:{i.importAll}"
  let isMod := (header.raw.find? (·.isOfKind ``Parser.Module.module)).isSome
  let isPrel := (header.raw.find? (·.isOfKind ``Parser.Module.prelude)).isSome
  s!"{isMod}:{isPrel}:{"\n".intercalate imps.toList}"

/-- Metadata stamps for the header's direct imports, so rebuilt local `.olean`s
invalidate the cached header environment. -/
def stampImports (header : TSyntax ``Parser.Module.header) : IO (Option (Array ImportStamp)) := do
  let mut out : Array ImportStamp := #[]
  for imp in Elab.headerToImports header do
    try
      let olean ← findOLean imp.module
      let md ← olean.metadata
      out := out.push { path := olean, mtime := md.modified, size := md.byteSize }
    catch _ =>
      return none
  return some out

def errorJson (errs : Array (Nat × String)) : Json :=
  Json.arr <| errs.map fun (line, text) => Json.mkObj [("line", line), ("text", text)]

def logErrors (log : MessageLog) : IO (Array (Nat × String)) := do
  let mut errs : Array (Nat × String) := #[]
  for m in log.toList do
    if m.severity == .error then
      errs := errs.push (m.pos.line, ← m.data.toString)
  return errs

/-- Result of loading/reusing a file's header environment. -/
inductive HeaderResult where
  | ready (env : Environment) (parserState : Parser.ModuleParserState) (hit : Bool) (nextHeader? : Option HeaderCache) (headerMsgs : MessageLog)
  | errors (errs : Array (Nat × String)) (msgLog : MessageLog) (keepAlive : Bool)
  | reload

def loadHeader (input : Parser.InputContext) (options : Options)
    (cache : WorkerCache) : IO HeaderResult := do
  let (header, parserState, headerMsgs) ← Parser.parseHeader input
  if headerMsgs.hasErrors then
    return .errors (← logErrors headerMsgs) headerMsgs cache.header?.isSome
  let importsKey := headerKeyOf header
  let headerRaw := String.Pos.Raw.extract input.inputString ⟨0⟩ parserState.pos
  let stamps? ← stampImports header
  match cache.header? with
  | some h =>
    match stamps? with
    | some stamps =>
      if h.importsKey == importsKey && h.stamps == stamps &&
          (h.headerMsgs.toList.isEmpty || (h.headerFile == input.fileName && h.headerRaw == headerRaw)) then
        return .ready h.env parserState true (some h) h.headerMsgs
      else
        return .reload
    | none => return .reload
  | none =>
    let (env, msgs) ← processHeader header options headerMsgs input
    if msgs.hasErrors then
      return .errors (← logErrors msgs) msgs false
    let hNew? := stamps?.map fun stamps =>
      { importsKey, stamps, env, headerFile := input.fileName, headerRaw, headerMsgs := msgs }
    return .ready env parserState false hNew? msgs

/-- A command elaborated with `Elab.async = true` whose proof tasks are
running in parallel on Lean's thread pool. -/
structure PendingCmd where
  startPos : String.Pos.Raw
  cmdText : String
  cmd : Syntax
  afterElab : Command.State
  cleanState : Command.State
  isQuiet : Bool

/-- Finish a pending command after awaiting its async `snapshotTasks`: collect
errors, info messages, and substituted info trees from sync and async snapshots. -/
def finishPending (source : String) (map : FileMap) (options : Options) (p : PendingCmd)
    (hasErrorRef : IO.Ref Bool) : IO CmdSnap := do
  let mut allMsgs := p.afterElab.messages
  for task in p.afterElab.snapshotTasks do
    for s in task.get.getAll do
      allMsgs := allMsgs ++ s.diagnostics.msgLog
  let cmdErrors ← if allMsgs.hasErrors then logErrors allMsgs else pure #[]
  if !cmdErrors.isEmpty then
    hasErrorRef.set true
  if p.isQuiet then
    return {
      startPos := p.startPos
      cmdText := p.cmdText
      cmdState := p.cleanState
      errors := cmdErrors
      rendered := #[]
      translated := cmdErrors.isEmpty
    }
  let mut cmdRendered : Array String := #[]
  let mut translated := false
  if cmdErrors.isEmpty && !(← hasErrorRef.get) then
    translated := true
    if let some range := p.cmd.getRange? then
      -- `beforeElab` starts with a fresh `infoState`, so every tree belongs to `p.cmd`.
      let infoSt := p.afterElab.infoState.substituteLazy.get
      let mut own : Trees := {}
      for tree in infoSt.trees do
        own := collectInto own tree
      let mut said : Array String := #[]
      for m in allMsgs.toList do
        if m.severity == .information && range.contains (map.ofPosition m.pos) then
          said := said.push (← m.data.toString)
      let final : ContextInfo := {
        env := p.afterElab.env
        fileMap := map
        ngen := p.afterElab.ngen
        options
      }
      let its ← items source final p.cmd own said.toList
      cmdRendered := its.map Item.markdown
  return {
    startPos := p.startPos
    cmdText := p.cmdText
    cmdState := p.cleanState
    errors := cmdErrors
    rendered := cmdRendered
    translated
  }

/-- Result of reading a file in `--serve` mode. -/
inductive ReadOutcome where
  | done (json : Json) (cache : WorkerCache) (keepAlive : Bool)
  | reload

/-- Elaborate `file` and translate it to Markdown JSON, reusing any unchanged
header environment and command prefix from `cache`, and pipelining proof
elaboration + English translation in parallel across CPU cores. `onStart` runs
before the first command does. -/
def readFile (file : String) (cache : WorkerCache) (onStart : IO Unit := pure ()) : IO ReadOutcome := do
  let source := (← IO.FS.readFile file).crlfToLf
  let input := Parser.mkInputContext source file
  let options := printOptions <| Elab.async.set {} true
  let (env, pstateStart, headerHit, nextHeader?) ← match ← loadHeader input options cache with
    | .ready e ps hit h _ => pure (e, ps, hit, h)
    | .errors errs _ keep =>
      return .done (Json.mkObj [("errors", errorJson errs), ("text", "")]) (if keep then { cache with file := "", snaps := #[] } else {}) keep
    | .reload => return .reload
  onStart
  let mut pstate := pstateStart
  let mut cmdState : Command.State := { Command.mkState env {} options with infoState.enabled := true }
  let mut reusing := headerHit && cache.file == file
  let mut reusedSnaps : Array CmdSnap := #[]
  let mut pendingTasks : Array (Task (Except IO.Error CmdSnap)) := #[]
  let hasErrorRef ← IO.mkRef false
  let mut idx := 0
  let map := input.fileMap
  while true do
    let startPos := pstate.pos
    let scope := cmdState.scopes.head!
    let pmctx := {
      env := cmdState.env
      options := scope.opts
      currNamespace := scope.currNamespace
      openDecls := scope.openDecls
    }
    let (cmd, nextPs, parseMsgs) := Parser.parseCommand input pmctx pstate {}
    let isDone := Parser.isTerminalCommand cmd
    if isDone && !parseMsgs.hasErrors then
      break
    let endPos := nextPs.pos
    let cmdStart := cmd.getPos?.getD startPos
    let cmdText := String.Pos.Raw.extract source cmdStart endPos
    let hit? :=
      if reusing then
        match cache.snaps[idx]? with
        | some prev =>
          if prev.cmdText == cmdText && (prev.translated || (!prev.errors.isEmpty && prev.startPos == startPos)) then
            some prev
          else none
        | none => none
      else none
    match hit? with
    | some snap =>
      if !snap.errors.isEmpty then
        hasErrorRef.set true
      cmdState := snap.cmdState
      reusedSnaps := reusedSnaps.push snap
    | none =>
      reusing := false
      let isQuiet := quiet.contains cmd.getKind
      let beforeElab : Command.State := {
        cmdState with
        messages := {}
        infoState := { enabled := !isQuiet }
        snapshotTasks := #[]
      }
      let cmdCtx : Command.Context := {
        cmdPos := startPos
        fileName := file
        fileMap := map
        snap? := none
        cancelTk? := none
      }
      let afterElab ← match (← EIO.toIO' <| (Command.elabCommandTopLevel cmd cmdCtx).run beforeElab) with
        | .ok (_, s) => pure { s with messages := parseMsgs ++ s.messages }
        | .error e => throw <| IO.Error.userError s!"unexpected internal error: {← e.toMessageData.toString}"
      if afterElab.messages.hasErrors then
        hasErrorRef.set true
      let cleanState : Command.State := {
        afterElab with
        messages := {}
        infoState := { enabled := true }
        snapshotTasks := #[]
      }
      cmdState := cleanState
      let pendingCmd : PendingCmd := { startPos, cmdText, cmd, afterElab, cleanState, isQuiet }
      -- Pipeline proof awaiting + English translation immediately while subsequent commands elaborate.
      let task ← IO.asTask (finishPending source map options pendingCmd hasErrorRef)
      pendingTasks := pendingTasks.push task
    pstate := nextPs
    idx := idx + 1
    if isDone then break

  let finishedPending : Array CmdSnap ← pendingTasks.mapM fun t => IO.ofExcept t.get

  let nextSnaps := reusedSnaps ++ finishedPending
  let mut allErrors : Array (Nat × String) := #[]
  let mut allRendered : Array String := #[]
  for s in nextSnaps do
    allErrors := allErrors ++ s.errors
  if allErrors.isEmpty then
    for s in nextSnaps do
      allRendered := allRendered ++ s.rendered
  let nextCache : WorkerCache := { cache with header? := nextHeader?, file, snaps := nextSnaps }
  let result :=
    if !allErrors.isEmpty then
      Json.mkObj [("errors", errorJson allErrors), ("text", "")]
    else
      Json.mkObj [("errors", Json.arr #[]), ("text", "\n\n".intercalate allRendered.toList ++ "\n")]
  return .done result nextCache nextHeader?.isSome

def formatMsgLog (log : MessageLog) : IO String := do
  let mut out := ""
  for m in log.toList do
    if !m.isSilent then
      out := out ++ (← m.toString)
  return out

/-- Commands that only change the environment or print what is in it. Any other
(`#eval`, `run_meta`, one a file or library defines) may do anything. -/
def pureCheckCmds : Std.HashSet Name :=
  quiet.insertMany [
    ``Parser.Command.declaration, `lemma, ``Parser.Command.mutual,
    ``Parser.Command.«in», ``Parser.Command.«attribute», ``Parser.Command.«export»,
    ``Parser.Command.«deriving», ``Parser.Command.«include», ``Parser.Command.«omit»,
    ``Parser.Command.check, ``Parser.Command.check_failure, ``Parser.Command.print,
    ``Parser.Command.printAxioms, `Lean.reduceCmd, ``Parser.Command.synth,
    `Lean.Parser.Command.«syntax», `Lean.Parser.Command.syntaxAbbrev,
    `Lean.Parser.Command.syntaxCat, `Lean.Parser.Command.«notation»,
    `Lean.Parser.Command.mixfix, `Lean.Parser.Command.«macro»,
    `Lean.Parser.Command.macro_rules, `Lean.Parser.Command.«elab»,
    `Lean.Parser.Command.elab_rules
  ]

/-- Whether running `cmd` again may do or print something else: it, one under
an `open … in`, or a term or tactic in it runs code or reads a file. -/
partial def isImpureCheckCmd (cmd : Syntax) : Bool :=
  if cmd.getKind == ``Parser.Command.«in» then
    isImpureCheckCmd cmd[0] || isImpureCheckCmd cmd[2]
  else if cmd.getKind == ``Parser.Command.mutual then
    cmd[1].getArgs.any isImpureCheckCmd
  else
    !pureCheckCmds.contains cmd.getKind ||
      (cmd.find? fun
        | .atom _ v => ["run_tac", "by_elab", "include_str"].contains v.trimAscii.toString
        | _ => false).isSome

/-- Result of checking a file in `--serve` mode (no `main`). -/
inductive CheckOutcome where
  | done (code : Nat) (cache : WorkerCache) (keepAlive : Bool)
  | reload

/-- Elaborate `file` as `lean <file>` does, reusing any unchanged header
environment and pure command prefix from `cache`. Each command's output goes to
`emit` once it and those before it are done; `emit ""` comes before the first
command runs. -/
def checkFile (file : String) (cache : WorkerCache) (emit : String → IO Unit) : IO CheckOutcome := do
  let source := (← IO.FS.readFile file).crlfToLf
  let input := Parser.mkInputContext source file
  let options := Elab.async.set {} true
  let (env, pstateStart, headerHit, nextHeader?, headerMsgs) ← match ← loadHeader input options cache with
    | .ready e ps hit h msgs => pure (e, ps, hit, h, msgs)
    | .errors _ msgLog keep =>
      emit (← formatMsgLog msgLog)
      return .done 1 (if keep then { cache with checkFile := "", checkSnaps := #[] } else {}) keep
    | .reload => return .reload
  let mut pstate := pstateStart
  let mut cmdState : Command.State := { Command.mkState env {} options with infoState.enabled := true }
  let mut reusing := headerHit && cache.checkFile == file
  let mut reusedSnaps : Array CheckSnap := #[]
  let mut pendingTasks : Array (Task (Except IO.Error CheckSnap)) := #[]
  let mut hasError := headerMsgs.hasErrors
  emit (← formatMsgLog headerMsgs)
  -- Done once the output of every command so far is out.
  let mut emitted : Task (Except IO.Error Unit) := .pure (.ok ())
  let mut idx := 0
  let map := input.fileMap
  while true do
    let startPos := pstate.pos
    let scope := cmdState.scopes.head!
    let pmctx := {
      env := cmdState.env
      options := scope.opts
      currNamespace := scope.currNamespace
      openDecls := scope.openDecls
    }
    let (cmd, nextPs, parseMsgs) := Parser.parseCommand input pmctx pstate {}
    let isDone := Parser.isTerminalCommand cmd
    if isDone && !parseMsgs.hasErrors then
      break
    let endPos := nextPs.pos
    let cmdStart := cmd.getPos?.getD startPos
    let cmdText := String.Pos.Raw.extract source cmdStart endPos
    let hit? :=
      if reusing then
        match cache.checkSnaps[idx]? with
        | some prev =>
          if !prev.impure && prev.cmdText == cmdText && (prev.output.isEmpty || prev.startPos == startPos) then
            some prev
          else none
        | none => none
      else none
    match hit? with
    | some snap =>
      if snap.hasError then
        hasError := true
      cmdState := snap.cmdState
      reusedSnaps := reusedSnaps.push snap
      unless snap.output.isEmpty do emit snap.output
    | none =>
      reusing := false
      let impure := isImpureCheckCmd cmd
      let beforeElab : Command.State := {
        cmdState with
        messages := {}
        infoState := { enabled := true }
        snapshotTasks := #[]
      }
      let cmdCtx : Command.Context := {
        cmdPos := startPos
        fileName := file
        fileMap := map
        snap? := none
        cancelTk? := none
      }
      let (streamOut, afterElab) ← IO.FS.withIsolatedStreams (isolateStderr := false) do
        match (← EIO.toIO' <| (Command.elabCommandTopLevel cmd cmdCtx).run beforeElab) with
        | .ok (_, s) => pure { s with messages := parseMsgs ++ s.messages }
        | .error e => throw <| IO.Error.userError s!"unexpected internal error: {← e.toMessageData.toString}"
      if afterElab.messages.hasErrors then
        hasError := true
      let cleanState : Command.State := {
        afterElab with
        messages := {}
        infoState := { enabled := true }
        snapshotTasks := #[]
      }
      cmdState := cleanState
      let task ← IO.asTask do
        let mut allMsgs := afterElab.messages
        for t in afterElab.snapshotTasks do
          for s in t.get.getAll do
            allMsgs := allMsgs ++ s.diagnostics.msgLog
        let cmdHasErr := allMsgs.hasErrors
        let msgOut ← formatMsgLog allMsgs
        pure ({ startPos, cmdText, cmdState := cleanState, output := streamOut ++ msgOut, hasError := cmdHasErr, impure } : CheckSnap)
      pendingTasks := pendingTasks.push task
      emitted ← IO.bindTask emitted fun before => do
        IO.ofExcept before
        IO.mapTask (t := task) fun snap => do
          let snap ← IO.ofExcept snap
          unless snap.output.isEmpty do emit snap.output
    pstate := nextPs
    idx := idx + 1
    if isDone then break

  let finishedPending : Array CheckSnap ← pendingTasks.mapM fun t => IO.ofExcept t.get
  IO.ofExcept emitted.get
  let nextSnaps := reusedSnaps ++ finishedPending
  if nextSnaps.any (·.hasError) then
    hasError := true
  let code := if hasError then 1 else 0
  let nextCache : WorkerCache := { cache with header? := nextHeader?, checkFile := file, checkSnaps := nextSnaps }
  return .done code nextCache nextHeader?.isSome

/-- Pre-load a file's import header into `cache` without elaborating its body
or executing any `#eval`s. -/
def warmFile (file : String) (cache : WorkerCache) : IO (Bool × WorkerCache) := do
  let source := (← IO.FS.readFile file).crlfToLf
  let input := Parser.mkInputContext source file
  let options := printOptions <| Elab.async.set {} true
  match ← loadHeader input options cache with
  | .ready _ _ _ hNew? _ => return (hNew?.isSome, { cache with header? := hNew? })
  | .errors _ _ keep => return (keep, if keep then cache else {})
  | .reload => return (false, {})

/-- Persistent JSON-lines server: reads `{"file":"..."}` (streaming result
inline after `\t`), `{"file":"...","out":"..."}`, `{"check":"..."}`, or
`{"warm":"..."}` per line from stdin, and replies with a sentinel-prefixed
line on stdout. `cwd` in a request is the folder it runs in. Before it, a check
gives its output in `\x01ORCHID+` lines, each a JSON string; one, maybe empty,
says that the file's commands are about to run. -/
def serve : IO UInt32 := do
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  let emit (text : String) : IO Unit := do
    stdout.putStrLn s!"\x01ORCHID+{(Json.str text).compress}"
    stdout.flush
  let mut cache : WorkerCache := {}
  while true do
    let line ← stdin.getLine
    if line.isEmpty then break
    let trimmed := line.trimAscii.toString
    if trimmed.isEmpty then continue
    let (reply, inlinePayload, shouldExit) ←
      try
        let req ← IO.ofExcept (Json.parse trimmed)
        if let .ok cwd := req.getObjValAs? String "cwd" then
          IO.Process.setCurrentDir cwd
        if let .ok checkPath := req.getObjValAs? String "check" then
          match ← checkFile checkPath cache emit with
          | .done code nextCache keepAlive =>
            cache := nextCache
            let fields := [("ok", Json.bool true), ("code", Json.num code)]
            let fields := if keepAlive then fields else fields ++ [("exit", Json.bool true)]
            pure (Json.mkObj fields, none, !keepAlive)
          | .reload =>
            pure (Json.mkObj [("ok", Json.bool false), ("reload", Json.bool true)], none, true)
        else if let .ok warmPath := req.getObjValAs? String "warm" then
          let (keepAlive, nextCache) ← warmFile warmPath cache
          cache := nextCache
          let fields := if keepAlive then [("ok", Json.bool true)] else [("ok", Json.bool true), ("exit", Json.bool true)]
          pure (Json.mkObj fields, none, !keepAlive)
        else
          let file ← IO.ofExcept (req.getObjValAs? String "file")
          match ← readFile file cache (emit "") with
          | .done result nextCache keepAlive =>
            cache := nextCache
            let fields := if keepAlive then [("ok", Json.bool true)] else [("ok", Json.bool true), ("exit", Json.bool true)]
            match req.getObjValAs? String "out" with
            | .ok out =>
              IO.FS.writeFile out result.compress
              pure (Json.mkObj fields, none, !keepAlive)
            | .error _ =>
              pure (Json.mkObj fields, some result.compress, !keepAlive)
          | .reload =>
            pure (Json.mkObj [("ok", Json.bool false), ("reload", Json.bool true)], none, true)
      catch e =>
        pure (Json.mkObj [("ok", Json.bool false), ("error", Json.str e.toString)], none, false)
    match inlinePayload with
    | some payload => stdout.putStrLn s!"\x01ORCHID:{reply.compress}\t{payload}"
    | none => stdout.putStrLn s!"\x01ORCHID:{reply.compress}"
    stdout.flush
    if shouldExit then break
  return 0

end InEnglish

open InEnglish in
unsafe def main (args : List String) : IO UInt32 := do
  enableInitializersExecution
  initSearchPath (← findSysroot)
  match args with
  | ["--serve"] => serve
  | [file, out] =>
    match ← readFile file {} with
    | .done result _ _ =>
      IO.FS.writeFile out result.compress
      return 0
    | .reload => throw <| IO.userError "unexpected reload in one-shot mode"
  | _ => throw <| IO.userError "usage: InEnglish <file> <out.json> | InEnglish --serve"
