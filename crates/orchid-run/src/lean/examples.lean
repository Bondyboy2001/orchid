/-
  The sum of the first n odd numbers is n².
  1 + 3 + 5 + ... + (2n - 1) = n * n
-/

/-- Sum of the first `n` odd numbers. -/
def sumOdds : Nat → Nat
  | 0     => 0
  | n + 1 => sumOdds n + (2 * n + 1)

theorem sumOdds_eq_sq (n : Nat) : sumOdds n = n * n := by
  induction n with
  | zero => rfl
  | succ k ih =>
    rw [sumOdds, ih, Nat.add_mul, Nat.mul_add]
    omega

-- Quick sanity check: 1 + 3 + 5 + 7 = 16
#eval sumOdds 4

theorem and_swap' (p q : Prop) (h : p ∧ q) : q ∧ p := by
  constructor
  · exact h.2
  · exact h.1
theorem or_swap' (p q : Prop) : p ∨ q → q ∨ p := by
  intro h
  cases h with
  | inl hp => right; exact hp
  | inr hq => left; exact hq
theorem ex (n : Nat) (h : ∃ k, n = 2 * k) : ∃ m, n * n = 2 * m := by
  obtain ⟨k, hk⟩ := h
  exists k * n
  rw [← Nat.mul_assoc, ← hk]
theorem shadow (n : Nat) : ∀ n : Nat, ∃ m : Nat, n < m ∧ ∀ m : Nat, m = m := by
  intro n
  refine ⟨n + 1, ?_, ?_⟩
  · omega
  · intro m
    rfl
theorem cal (a b c : Nat) (h : a = b) (h2 : b = c) : a = c := by
  calc a = b := h
    _ = c := by rw [h2]
theorem hav (a b : Nat) (h : a ≤ b) : a ≤ b + 1 := by
  have h1 : b ≤ b + 1 := by omega
  have h2 := Nat.le_trans h h1
  exact h2
theorem byc (p : Prop) [Decidable p] : p ∨ ¬p := by
  by_cases h : p
  · left; assumption
  · right; assumption
theorem unf (a b : Nat) : a = b ∨ a ≠ b := by
  rcases Nat.lt_or_ge a b with h | h
  · right; omega
  · omega
theorem nn (p : Prop) : ¬(p ∧ ¬p) := by
  intro h
  exact h.2 h.1
theorem term (p : Prop) (h : p) : p := h
theorem simpat (a b : Nat) (h : a + 0 = b) : a = b := by
  simp at h
  exact h
theorem spl (n : Nat) : (if n = 0 then 1 else 2) > 0 := by
  split <;> omega
theorem cas (n : Nat) (h : n ≠ 0) : ∃ k, n = k + 1 := by
  cases n
  case zero => contradiction
  case succ m => exact ⟨m, rfl⟩
theorem both (a : Nat) : a < a + 1 ∧ a < a + 2 := by
  constructor <;> omega
theorem nxt (p q : Prop) (hp : p) (hq : q) : p ∧ q := by
  constructor
  exact hp
  exact hq
example (x : Nat) : x + 0 = x := by
  show x = x
  rfl
theorem many (a b : Nat) (h : a = b) : (a = b ∧ b = a) ∧ a ≤ b := by
  refine ⟨⟨?_, ?_⟩, ?_⟩
  all_goals omega
theorem oldind (n : Nat) : 0 + n = n := by
  induction n
  · rfl
  · next k ih => rw [← Nat.add_assoc, ih]
theorem em (p : Prop) (h : False) : p := by
  cases h
theorem exf (p : Prop) (a : Nat) (h : a < a) : p := by
  exfalso
  omega
theorem opn : (∀ n : Nat, ∃ m : Nat, m > n) → True := by
  intro _
  trivial
theorem sub (a b : Nat) (h : a = b) : b = a := by
  subst h
  rfl
theorem cc (a b c d : Nat) (h : a = b) (h2 : b = c) (h3 : c = d) : a = d :=
  calc a = b := h
    _ = c := h2
    _ = d := by omega
theorem fst (n : Nat) : n = n := by
  first
  | omega
  | rfl
theorem idk (p q : Prop) (h : p → q) (hp : p) : q := by
  apply h
  skip
  exact hp
theorem suf (a : Nat) : a < a + 2 := by
  suffices h : a < a + 1 by omega
  omega
theorem ad (a : Nat) : a = a := by admit
theorem unq (f : Nat → Nat) (P : Nat → Prop) (h : ∀ x y, f x = f y → x = y) (h' : ¬ ∀ n, P n) : ∀ x, f x = f x := fun _ => rfl
namespace Foo
variable (α : Type)
structure Point where
  x : Nat
  y : Nat
  pos : 0 < x
class Shape (α : Type) where
  area : α → Nat
inductive Tree (α : Type) where
  | leaf : Tree α
  | node : Tree α → α → Tree α → Tree α
def Tree.size {α : Type} : Tree α → Nat
  | .leaf => 0
  | .node l _ r => l.size + 1 + r.size
inductive Even : Nat → Prop
  | zero : Even 0
  | step (n : Nat) (h : Even n) : Even (n + 2)
def double (n : Nat) : Nat := n + n
abbrev five : Nat := 5
def IsBig (n : Nat) : Prop := n > 100 ∧ (n < 1000 ∨ n = 5000)
instance : Shape Nat where
  area n := n
instance : Add Point := ⟨fun a b => ⟨a.x + b.x, a.y, Nat.add_pos_left a.pos _⟩⟩
axiom magic : ∀ n : Nat, IsBig n → Even n
theorem useMagic (n : Nat) (h : IsBig n) : Even n := magic n h
theorem todo (n : Nat) : n = n + 0 := by
  sorry
theorem todo2 (n : Nat) : n = n + 0 := by
  have h : n = n := sorry
  rfl
theorem uses (n : Nat) : n = n + 0 := todo n
theorem mixed (a b c : Prop) : (a ∧ (b ∨ c)) ↔ ((a ∧ b) ∨ (a ∧ c)) := by
  constructor
  · rintro ⟨ha, hb | hc⟩
    · exact Or.inl ⟨ha, hb⟩
    · exact Or.inr ⟨ha, hc⟩
  · intro h
    match h with
    | .inl ⟨ha, hb⟩ => exact ⟨ha, .inl hb⟩
    | .inr ⟨ha, hc⟩ => exact ⟨ha, .inr hc⟩
def fact : Nat → Nat
  | 0 => 1
  | n+1 => (n+1) * fact n
mutual
def ev : Nat → Bool
  | 0 => true
  | n+1 => od n
def od : Nat → Bool
  | 0 => false
  | n+1 => ev n
end
theorem fact_pos : ∀ n, 0 < fact n
  | 0 => by decide
  | n+1 => by
    simp only [fact]
    exact Nat.mul_pos (Nat.succ_pos n) (fact_pos n)
macro "mytac" : tactic => `(tactic| omega)
theorem my (a : Nat) : a < a + 1 := by mytac
def cls (n : Nat) : String := if n < 5 then "small" else "big"
#eval fact 5
#eval IO.println "hi"
#check fact_pos
partial def loop (n : Nat) : Nat := loop (n+1)
def poly {β : Type} [Inhabited β] (f : β → Nat) (xs : List β) : Nat := f (xs.headD default)
theorem neg_int (x : Int) (h : x = -3) : x + 3 = 0 := by omega
theorem list_lit : [1, 2, 3].length = 3 := by rfl
theorem not_in_list (x : Nat) (xs : List Nat) (h : ¬ (x ∈ xs)) : x ∉ xs := by exact h
theorem inj_eq (f : Nat → Nat) (hf : Function.Injective f) (a b : Nat) (h : f a = f b) : a = b := by exact hf h
theorem sub_zero (n₁ : Nat) : n₁ + 0 = n₁ := by rw [Nat.add_zero]
theorem simpa_use (a b : Nat) (h : a + 0 = b) : a = b := by simpa using h
theorem ext_fun (f g : Nat → Nat) (h : ∀ x, f x = g x) : f = g := by
  funext x
  exact h x
theorem by_grind (a b : Nat) (h : a = b) : a + 1 = b + 1 := by grind
end Foo
