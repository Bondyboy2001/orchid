import Mathlib.LinearAlgebra.Matrix.Trace
import Mathlib.Data.Matrix.Basic
import Mathlib.LinearAlgebra.Matrix.Determinant.Basic
import Mathlib.Data.Real.Basic
import Mathlib.Tactic

open Matrix

/-- No two finite-dimensional rational matrices satisfy AB - BA = I. -/
theorem no_canonical_commutation (n : ℕ) (hn : 0 < n)
    (A B : Matrix (Fin n) (Fin n) ℚ) : A * B - B * A ≠ 1 := by
  intro h
  have := congrArg Matrix.trace h
  rw [trace_sub, trace_mul_comm, sub_self, trace_one, Fintype.card_fin] at this
  exact absurd this.symm (by exact_mod_cast hn.ne')

/-- Idempotent matrix decomposition: every vector splits into range and kernel. -/
theorem mat_proj_decomp {n : ℕ} (P : Matrix (Fin n) (Fin n) ℚ) (hP : P * P = P)
    (v : Fin n → ℚ) :
    P *ᵥ v + (v - P *ᵥ v) = v ∧ P *ᵥ (P *ᵥ v) = P *ᵥ v ∧ P *ᵥ (v - P *ᵥ v) = 0 := by
  refine ⟨by abel, ?_, ?_⟩
  · rw [mulVec_mulVec, hP]
  · rw [mulVec_sub, mulVec_mulVec, hP, sub_self]

/-- Transpose of a matrix product reverses order. -/
theorem transpose_inv_symm {n : ℕ} (A B : Matrix (Fin n) (Fin n) ℚ) :
    (A * B)ᵀ = Bᵀ * Aᵀ := by
  rw [transpose_mul]

/-- Trace of a commutator is zero. -/
theorem trace_commutator {n : ℕ} (A B : Matrix (Fin n) (Fin n) ℚ) :
    Matrix.trace (A * B - B * A) = 0 := by
  rw [trace_sub, trace_mul_comm, sub_self]

/-- Square of an even integer is even. -/
theorem even_sq_of_even (n : ℤ) (h : Even n) : Even (n ^ 2) := by
  rcases h with ⟨k, rfl⟩
  use 2 * k ^ 2
  ring

/-- Infinitely many naturals exceed any bound, by contradiction. -/
theorem not_bounded_nat : ¬ ∃ M : ℕ, ∀ n : ℕ, n ≤ M := by
  intro ⟨M, hM⟩
  have h := hM (M + 1)
  omega

/-- Casts and inequalities with `exact_mod_cast` / `norm_cast`. -/
theorem cast_pos_ne_zero (n : ℕ) (hn : 0 < n) : (n : ℚ) ≠ 0 := by
  exact_mod_cast hn.ne'

/-- Sum over Finset with rewrite. -/
theorem sum_add_const (s : Finset ℕ) (c : ℕ) :
    ∑ x ∈ s, (x + c) = (∑ x ∈ s, x) + s.card * c := by
  rw [Finset.sum_add_distrib, Finset.sum_const, smul_eq_mul]

/-- Proof with `have` using `congrArg` and `Eq.symm`. -/
theorem sq_eq_of_eq (a b : ℚ) (h : a = b) : b ^ 2 = a ^ 2 := by
  have := congrArg (fun x => x ^ 2) h
  exact this.symm

/-- `by_contra` with `absurd`. -/
theorem ne_of_lt_rat (x y : ℚ) (h : x < y) : x ≠ y := by
  by_contra hxy
  rw [hxy] at h
  exact lt_irrefl y h



theorem odd_add_odd (m n : ℕ) (hm : Odd m) (hn : Odd n) : Even (m + n) := by
  obtain ⟨a, ha⟩ := hm
  obtain ⟨b, hb⟩ := hn
  refine ⟨a + b + 1, ?_⟩
  rw [ha, hb]
  ring

theorem trace_zero_of_eq {n : ℕ} (A B C : Matrix (Fin n) (Fin n) ℝ) (h : A = B * C) (h0 : C * B = 0) :
    A.trace = 0 := by
  rw [h, trace_mul_comm, h0, trace_zero]

theorem det_sq {n : ℕ} (A : Matrix (Fin n) (Fin n) ℝ) (h : A * A = 1) : A.det * A.det = 1 := by
  have h2 := congrArg det h
  rw [det_mul, det_one] at h2
  exact h2

theorem sq_nonneg_sum (a b : ℝ) : 2 * a * b ≤ a ^ 2 + b ^ 2 := by
  have h := sq_nonneg (a - b)
  nlinarith

theorem subset_trans' {α : Type} (s t u : Set α) (h1 : s ⊆ t) (h2 : t ⊆ u) : s ⊆ u := by
  intro x hx
  exact h2 (h1 hx)

theorem inter_comm' {α : Type} (s t : Set α) : s ∩ t = t ∩ s := by
  ext x
  constructor
  · rintro ⟨hs, ht⟩
    exact ⟨ht, hs⟩
  · rintro ⟨ht, hs⟩
    exact ⟨hs, ht⟩

theorem comp_inj {α β γ : Type} (f : α → β) (g : β → γ) (hf : Function.Injective f)
    (hg : Function.Injective g) : Function.Injective (g ∘ f) := by
  intro x y hxy
  apply hf
  apply hg
  exact hxy

theorem no_max (f : ℕ → ℕ) (hf : ∀ n, f n < f (n + 1)) : ¬ ∃ M, ∀ n, f n ≤ M := by
  rintro ⟨M, hM⟩
  have key : ∀ n, n ≤ f n := by
    intro n
    induction n with
    | zero => exact Nat.zero_le _
    | succ k ih =>
      have := hf k
      omega
  have h1 := key (M + 1)
  have h2 := hM (M + 1)
  exact absurd (le_trans h1 h2) (by omega)

theorem int_cast_eq (a b : ℤ) (h : (a : ℝ) = b) : a = b := by
  exact_mod_cast h

theorem push (a b : ℕ) (h : ((a + b : ℕ) : ℝ) = 5) : (a : ℝ) + b = 5 := by
  push_cast at h
  exact h

theorem contra (a b : ℝ) (h : a < b) (h' : b ≤ a) : False := by
  have := lt_of_lt_of_le h h'
  exact lt_irrefl a this

theorem contra2 (p q : Prop) (h : p → q) (hq : ¬ q) : ¬ p := by
  intro hp
  exact hq (h hp)

theorem fn (f g : ℝ → ℝ) (h : f = g) : f 2 = g 2 := by
  have := congrFun h 2
  exact this

theorem trace_add {n : ℕ} (A : Matrix (Fin n) (Fin n) ℝ) (h : A = 1) (hn : n = 3) : A.trace = 3 := by
  subst hn
  rw [h, trace_one, Fintype.card_fin]
  norm_num

theorem uses_own {n : ℕ} (A : Matrix (Fin 3) (Fin 3) ℝ) (h : A = 1) : A.trace = 3 := by
  exact trace_add A h rfl

theorem fin_map {n : ℕ} (f : Fin n → Fin n) (hf : Function.Injective f) : Function.Surjective f := by
  exact Finite.surjective_of_injective hf

theorem or_case (a b : ℝ) (h : a = 0 ∨ b = 0) : a * b = 0 := by
  rcases h with h | h
  · rw [h, zero_mul]
  · rw [h, mul_zero]

theorem not_prop (P : ℕ → Prop) (h : ¬ ∃ n, P n) : ¬ P 3 := by
  intro h3
  exact h ⟨3, h3⟩

theorem calcy (a b c : ℝ) (h : a = b) (h' : b = c) : a + 1 = c + 1 := by
  calc a + 1 = b + 1 := by rw [h]
    _ = c + 1 := by rw [h']

section Projection
variable {K V : Type*} [Field K] [AddCommGroup V] [Module K V]

theorem proj_decomp (P : V →ₗ[K] V) (hP : P ∘ₗ P = P) (x : V) :
    x - P x ∈ LinearMap.ker P ∧ P x ∈ LinearMap.range P ∧ x = (x - P x) + P x := by
  refine ⟨?_, ⟨x, rfl⟩, by abel⟩
  rw [LinearMap.mem_ker, map_sub, ← LinearMap.comp_apply, hP, sub_self]

theorem proj_ker_inf_range (P : V →ₗ[K] V) (hP : P ∘ₗ P = P) :
    LinearMap.ker P ⊓ LinearMap.range P = ⊥ := by
  rw [eq_bot_iff]
  rintro _ ⟨hk, y, rfl⟩
  have hk' : P (P y) = 0 := hk
  rw [← LinearMap.comp_apply, hP] at hk'
  simp [hk']

/-- The only possible eigenvalues of a projection are 0 and 1. -/
theorem proj_eigen (P : V →ₗ[K] V) (hP : P ∘ₗ P = P) {μ : K} {v : V}
    (hv : v ≠ 0) (h : P v = μ • v) : μ = 0 ∨ μ = 1 := by
  have : (μ * μ) • v = μ • v := by
    rw [mul_smul, ← h, ← map_smul, ← h, ← LinearMap.comp_apply, hP]
  have h2 : (μ * μ - μ) • v = 0 := by rw [sub_smul, this, sub_self]
  rcases smul_eq_zero.mp h2 with h3 | h3
  · have : μ * (μ - 1) = 0 := by rw [mul_sub, mul_one]; exact h3
    rcases mul_eq_zero.mp this with h4 | h4
    · exact Or.inl h4
    · exact Or.inr (sub_eq_zero.mp h4)
  · exact absurd h3 hv
end Projection

theorem nilpotent_det_zero {n : ℕ} (A : Matrix (Fin n) (Fin n) ℚ) (k : ℕ)
    (hk : A ^ k = 0) (hn : 0 < n) (hk0 : 0 < k) : A.det = 0 := by
  have : Nonempty (Fin n) := ⟨⟨0, hn⟩⟩
  have h := congrArg Matrix.det hk
  rw [det_pow, det_zero] at h
  exact pow_eq_zero_iff hk0.ne' |>.mp h

