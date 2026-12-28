> [!theorem] Theorem — **no\_canonical\_commutation**
> Let $n \in \mathbb{N}$. Suppose that $n > 0$. Let $A, B \in M_{n}(\mathbb{Q})$. Then $AB - BA \neq I$.
>
> > [!proof]
> > - Suppose for contradiction that $AB - BA = I$ (`h`).
> > - Taking the trace of both sides, we have $\operatorname{tr}(AB - BA) = \operatorname{tr}(I)$.
> > - Since $\operatorname{tr}(AB - BA) = 0$ and $\operatorname{tr}(I) = n$ by linearity of the trace and cyclicity of the trace, we have $0 = n$.
> > - This contradicts $n \neq 0$, which follows from $n > 0$.

> [!theorem] Theorem — **mat\_proj\_decomp**
> Let $n \in \mathbb{N}$ and let $P \in M_{n}(\mathbb{Q})$. Suppose that $PP = P$. Let $v \in {\mathbb{Q}}^{n}$. Then $Pv + (v - Pv) = v$, $P(Pv) = Pv$ and $P(v - Pv) = 0$.
>
> > [!proof]
> > - We show each part in turn.
> > 	- We show that $Pv + (v - Pv) = v$. This follows by abelian group algebra.
> > - We show that $P(Pv) = Pv$.
> > 	- Step by step:
> >
> > 	  $$
> > 	  \begin{aligned}
> > 	  P(Pv) &= (PP)v && \text{(by associativity of matrix-vector multiplication)} \\
> > 	   &= Pv && \text{(by }PP = P\text{)}
> > 	  \end{aligned}
> > 	  $$
> >
> > - We show that $P(v - Pv) = 0$.
> > 	- Step by step:
> >
> > 	  $$
> > 	  \begin{aligned}
> > 	  P(v - Pv) &= Pv - P(Pv) && \text{(by linearity of matrix-vector multiplication)} \\
> > 	   &= Pv - (PP)v && \text{(by associativity of matrix-vector multiplication)} \\
> > 	   &= Pv - Pv && \text{(by }PP = P\text{)} \\
> > 	   &= 0 && \text{(by subtracting a value from itself)}
> > 	  \end{aligned}
> > 	  $$

> [!theorem] Theorem — **transpose\_inv\_symm**
> Let $n \in \mathbb{N}$ and let $A, B \in M_{n}(\mathbb{Q})$. Then ${(AB)}^{\mathsf{T}} = {B}^{\mathsf{T}}{A}^{\mathsf{T}}$.
>
> > [!proof]
> > - This follows from the transpose of a product.

> [!theorem] Theorem — **trace\_commutator**
> Let $n \in \mathbb{N}$ and let $A, B \in M_{n}(\mathbb{Q})$. Then $\operatorname{tr}(AB - BA) = 0$.
>
> > [!proof]
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   \operatorname{tr}(AB - BA) &= \operatorname{tr}(AB) - \operatorname{tr}(BA) && \text{(by linearity of the trace)} \\
> >    &= \operatorname{tr}(BA) - \operatorname{tr}(BA) && \text{(by cyclicity of the trace)} \\
> >    &= 0 && \text{(by subtracting a value from itself)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **even\_sq\_of\_even**
> Let $n \in \mathbb{Z}$. Suppose that $n$ is even. Then ${n}^{2}$ is even.
>
> > [!proof]
> > - From the fact that $n$ is even, we get $k \in \mathbb{Z}$. It remains to show that ${(k + k)}^{2}$ is even.
> > - Choosing $2{k}^{2}$, it remains to show that ${(k + k)}^{2} = 2{k}^{2} + 2{k}^{2}$.
> > - This follows by algebra.

> [!theorem] Theorem — **not\_bounded\_nat**
> There is no $M \in \mathbb{N}$ such that for every $n \in \mathbb{N}$, $n \le M$.
>
> > [!proof]
> > - Let $M \in \mathbb{N}$. Suppose for contradiction that for every $n \in \mathbb{N}$, $n \le M$ (`hM`).
> > - From `hM` applied to $M + 1$, we have $M + 1 \le M$ (`h`).
> > - This follows by integer arithmetic.

> [!theorem] Theorem — **cast\_pos\_ne\_zero**
> Let $n \in \mathbb{N}$. Suppose that $n > 0$. Then $n \neq 0$.
>
> > [!proof]
> > - This follows from $n > 0$.

> [!theorem] Theorem — **sum\_add\_const**
> Let $s \subseteq \mathbb{N}$ be a finite set and let $c \in \mathbb{N}$. Then:
>
> $$
> \sum_{x \in s} (x + c) = \sum_{x \in s} x + |s| \cdot c
> $$
>
> > [!proof]
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   & \sum_{x \in s} (x + c) \\
> >   &\quad = \sum_{x \in s} x + \sum_{x \in s} c && \text{(by linearity of summation)} \\
> >   &\quad = \sum_{x \in s} x + |s| \cdot c && \text{(by summing a constant)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **sq\_eq\_of\_eq**
> Let $a, b \in \mathbb{Q}$. Suppose that $a = b$. Then ${b}^{2} = {a}^{2}$.
>
> > [!proof]
> > - Squaring both sides, we have ${a}^{2} = {b}^{2}$.
> > - Swapping the two sides proves this.

> [!theorem] Theorem — **ne\_of\_lt\_rat**
> Let $x, y \in \mathbb{Q}$. Suppose that $x < y$. Then $x \neq y$.
>
> > [!proof]
> > - Suppose for contradiction that $x = y$ (`hxy`).
> > - Using $x = y$, we have $y < y$ (`h`).
> > - This is a contradiction, since $y < y$ is impossible.

> [!theorem] Theorem — **odd\_add\_odd**
> Let $m, n \in \mathbb{N}$. Suppose that $m$ is odd and $n$ is odd. Then $m + n$ is even.
>
> > [!proof]
> > - From the fact that $m$ is odd, we get $a \in \mathbb{N}$. We have $m = 2a + 1$ (`ha`).
> > - From the fact that $n$ is odd, we get $b \in \mathbb{N}$. We have $n = 2b + 1$ (`hb`).
> > - Choosing $a + b + 1$, it remains to show that $m + n = a + b + 1 + (a + b + 1)$.
> > - Using $m = 2a + 1$ and $n = 2b + 1$, it remains to show:
> >
> >   $$
> >   2a + 1 + (2b + 1) = a + b + 1 + (a + b + 1)
> >   $$
> >
> > - This follows by algebra.

> [!theorem] Theorem — **trace\_zero\_of\_eq**
> Let $n \in \mathbb{N}$ and let $A, B, C \in M_{n}(\mathbb{R})$. Suppose that $A = BC$ and $CB = 0$. Then $\operatorname{tr}(A) = 0$.
>
> > [!proof]
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   \operatorname{tr}(A) &= \operatorname{tr}(BC) && \text{(by }A = BC\text{)} \\
> >    &= \operatorname{tr}(CB) && \text{(by cyclicity of the trace)} \\
> >    &= \operatorname{tr}(0) && \text{(by }CB = 0\text{)} \\
> >    &= 0 && \text{(by the trace of the zero matrix)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **det\_sq**
> Let $n \in \mathbb{N}$ and let $A \in M_{n}(\mathbb{R})$. Suppose that $AA = I$. Then $\det(A) \cdot \det(A) = 1$.
>
> > [!proof]
> > - Taking the determinant of both sides, we have $\det(AA) = \det(I)$ (`h2`).
> > - Since $\det(AA) = \det(A) \cdot \det(A)$ and $\det(I) = 1$ by multiplicativity of the determinant and the determinant of the identity matrix, we have $\det(A) \cdot \det(A) = 1$ (`h2`).
> > - This is exactly `h2`.

> [!theorem] Theorem — **sq\_nonneg\_sum**
> Let $a, b \in \mathbb{R}$. Then $2a \cdot b \le {a}^{2} + {b}^{2}$.
>
> > [!proof]
> > - From `sq_nonneg`, we have ${(a - b)}^{2} \ge 0$ (`h`).
> > - This follows by arithmetic on inequalities.

> [!theorem] Theorem — **subset\_trans'**
> Let $α$ be a type and let $s, t, u \subseteq α$. Suppose that $s \subseteq t$ and $t \subseteq u$. Then $s \subseteq u$.
>
> > [!proof]
> > - Let $x \in α$. Suppose that $x \in s$ (`hx`). It remains to show that $x \in u$.
> > - This follows from $t \subseteq u$, $s \subseteq t$ and $x \in s$.

> [!theorem] Theorem — **inter\_comm'**
> Let $α$ be a type and let $s, t \subseteq α$. Then $s \cap t = t \cap s$.
>
> > [!proof]
> > - Comparing pointwise, let $x \in α$. It remains to show that $x \in s \cap t$ if and only if $x \in t \cap s$.
> > - We show each part in turn.
> > - We show that if $x \in s \cap t$, then $x \in t \cap s$.
> > 	- Suppose that $x \in s$ (`hs`). Suppose that $x \in t$ (`ht`). It remains to show that $x \in t \cap s$.
> > 	- This follows from $x \in t$ and $x \in s$.
> > - We show that if $x \in t \cap s$, then $x \in s \cap t$.
> > 	- Suppose that $x \in t$ (`ht`). Suppose that $x \in s$ (`hs`). It remains to show that $x \in s \cap t$.
> > 	- This follows from $x \in s$ and $x \in t$.

> [!theorem] Theorem — **comp\_inj**
> Let $α, β, γ$ be types, let $f : α \to β$ and let $g : β \to γ$. Suppose that $f$ is injective and $g$ is injective. Then $g \circ f$ is injective.
>
> > [!proof]
> > - Let $x, y \in α$. Suppose that $(g \circ f)(x) = (g \circ f)(y)$ (`hxy`). It remains to show that $x = y$.
> > - Using the fact that $f$ is injective, it remains to show that $f(x) = f(y)$.
> > - Using the fact that $g$ is injective, it remains to show that $g(f(x)) = g(f(y))$.
> > - This is exactly `hxy`.

> [!theorem] Theorem — **no\_max**
> Let $f : \mathbb{N} \to \mathbb{N}$. Suppose that for every $n \in \mathbb{N}$, $f(n) < f(n + 1)$. Then there is no $M \in \mathbb{N}$ such that for every $n \in \mathbb{N}$, $f(n) \le M$.
>
> > [!proof]
> > - Let $M \in \mathbb{N}$. Suppose for contradiction that for every $n \in \mathbb{N}$, $f(n) \le M$ (`hM`).
> > - **Claim** (`key`): for every $n \in \mathbb{N}$, $n \le f(n)$.
> > 	- Let $n \in \mathbb{N}$. It remains to show that $n \le f(n)$.
> > 	- We use induction on $n$:
> > 	- **Base case** ($n = 0$)
> > 	- We show that $f(0) \ge 0$. This follows from `Nat.zero_le`.
> > 	- **Inductive step** ($n = k + 1$)
> > 	- Let $k \in \mathbb{N}$. Suppose that $k \le f(k)$ (`ih`).
> > 	- We show that $k + 1 \le f(k + 1)$.
> > 	- From `hf` applied to $k$, we have $f(k) < f(k + 1)$.
> > 	- This follows by integer arithmetic.
> > - From `key` applied to $M + 1$, we have $M + 1 \le f(M + 1)$ (`h1`).
> > - From `hM` applied to $M + 1$, we have $f(M + 1) \le M$ (`h2`).
> > - We have both $M + 1 \le M$ and $M + 1 \nleq M$, a contradiction.
> > 	- We show that $M + 1 \nleq M$. This follows by integer arithmetic.

> [!theorem] Theorem — **int\_cast\_eq**
> Let $a, b \in \mathbb{Z}$. Suppose that $a = b$. Then $a = b$.
>
> > [!proof]
> > - This is exactly `h`.

> [!theorem] Theorem — **push**
> Let $a, b \in \mathbb{N}$. Suppose that $a + b = 5$. Then $a + b = 5$.
>
> > [!proof]
> > - Simplifying, we have $a + b = 5$ (`h`).
> > - This is exactly `h`.

> [!theorem] Theorem — **contra**
> Let $a, b \in \mathbb{R}$. Suppose that $a < b$. Then $b \nleq a$.
>
> > [!proof]
> > - From $a < b$, $b \le a$ and transitivity, we have $a < a$.
> > - This is a contradiction, since $a < a$ is impossible.

> [!theorem] Theorem — **contra2**
> Let $p, q$ be propositions. Suppose that (if $p$, then $q$) and $\neg q$. Then $\neg p$.
>
> > [!proof]
> > - Suppose for contradiction that $p$ (`hp`).
> > - We have both $q$ and $\neg q$, a contradiction.

> [!theorem] Theorem — **fn**
> Let $f, g : \mathbb{R} \to \mathbb{R}$. Suppose that $f = g$. Then $f(2) = g(2)$.
>
> > [!proof]
> > - Evaluating both sides at $2$, we have $f(2) = g(2)$.
> > - We already have this.

> [!theorem] Theorem — **\_root\_.trace\_add**
> Let $n \in \mathbb{N}$ and let $A \in M_{n}(\mathbb{R})$. Suppose that $A = I$ and $n = 3$. Then $\operatorname{tr}(A) = 3$.
>
> > [!proof]
> > - Substituting $n = 3$, we get $A \in M_{3}(\mathbb{R})$.
> > - Using $A = I$, the trace of the identity matrix and the cardinality of a finite index set, it remains to show that $3 = 3$.
> > - This follows by calculation.

> [!theorem] Theorem — **uses\_own**
> Let $n \in \mathbb{N}$ and let $A \in M_{3}(\mathbb{R})$. Suppose that $A = I$. Then $\operatorname{tr}(A) = 3$.
>
> > [!proof]
> > - This follows from $A = I$ and `trace_add`.

> [!theorem] Theorem — **fin\_map**
> Let $n \in \mathbb{N}$ and let $f : \operatorname{Fin}(n) \to \operatorname{Fin}(n)$. Suppose that $f$ is injective. Then $f$ is surjective.
>
> > [!proof]
> > - This follows from the fact that $f$ is injective and `Finite.surjective_of_injective`.

> [!theorem] Theorem — **or\_case**
> Let $a, b \in \mathbb{R}$. Suppose that $a = 0$ or $b = 0$. Then $a \cdot b = 0$.
>
> > [!proof]
> > - We split into cases, using the fact that $a = 0$ or $b = 0$.
> > - Suppose that $a = 0$ (`h`).
> > 	- We show that $a \cdot b = 0$.
> > 	- Step by step:
> >
> > 	  $$
> > 	  \begin{aligned}
> > 	  a \cdot b &= 0 \cdot b && \text{(by }a = 0\text{)} \\
> > 	   &= 0 && \text{(by multiplying by 0)}
> > 	  \end{aligned}
> > 	  $$
> >
> > - Suppose that $b = 0$ (`h`).
> > 	- We show that $a \cdot b = 0$.
> > 	- Step by step:
> >
> > 	  $$
> > 	  \begin{aligned}
> > 	  a \cdot b &= a \cdot 0 && \text{(by }b = 0\text{)} \\
> > 	   &= 0 && \text{(by multiplying by 0)}
> > 	  \end{aligned}
> > 	  $$

> [!theorem] Theorem — **not\_prop**
> Let $P : \mathbb{N} \to \text{Prop}$ be a predicate. Suppose that there is no $n \in \mathbb{N}$ such that $P(n)$. Then $\neg P(3)$.
>
> > [!proof]
> > - Suppose for contradiction that $P(3)$ (`h3`).
> > - We have both (there is $n \in \mathbb{N}$ such that $P(n)$) and (there is no $n \in \mathbb{N}$ such that $P(n)$), a contradiction.

> [!theorem] Theorem — **calcy**
> Let $a, b, c \in \mathbb{R}$. Suppose that $a = b$ and $b = c$. Then $a + 1 = c + 1$.
>
> > [!proof]
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   a + 1 &= b + 1 && \text{(by }a = b\text{)} \\
> >    &= c + 1 && \text{(by }b = c\text{)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **proj\_decomp**
> Let $K, V$ be types. Suppose that $K$ is a field, $V$ is an abelian group and $V$ is a module over $K$. Let $P : V \to V$ be a linear map. Suppose that $P \circ P = P$. Let $x \in V$. Then $x - P(x) \in \ker(P)$, $P(x) \in \operatorname{im}(P)$ and $x = x - P(x) + P(x)$.
>
> > [!proof]
> > - As $P(x) \in \operatorname{im}(P)$ by choosing $x$, it remains to show that $x - P(x) \in \ker(P)$.
> > 	- We show that $x = x - P(x) + P(x)$. This follows by abelian group algebra.
> > - This follows from `LinearMap.mem_ker`, preservation of differences, the definition of composition, $P \circ P = P$ and subtracting a value from itself.

> [!theorem] Theorem — **proj\_ker\_inf\_range**
> Let $K, V$ be types. Suppose that $K$ is a field, $V$ is an abelian group and $V$ is a module over $K$. Let $P : V \to V$ be a linear map. Suppose that $P \circ P = P$. Then $\ker(P) \cap \operatorname{im}(P) = \{0\}$.
>
> > [!proof]
> > - Using `eq_bot_iff`, it remains to show that $\ker(P) \cap \operatorname{im}(P) \subseteq \{0\}$.
> > - Let $y \in V$. Suppose that $P(y) \in \ker(P)$ (`hk`). It remains to show that $P(y) \in \{0\}$.
> > - From $P(y) \in \ker(P)$, we have $P(P(y)) = 0$ (`hk'`).
> > - Since $P(P(y)) = P(y)$ by the definition of composition and $P \circ P = P$, we have $P(y) = 0$ (`hk'`).
> > - This follows by simplifying using $P(y) = 0$.

> [!theorem] Theorem — **proj\_eigen**
> Let $K, V$ be types. Suppose that $K$ is a field, $V$ is an abelian group and $V$ is a module over $K$. Let $P : V \to V$ be a linear map. Suppose that $P \circ P = P$. Let $μ \in K$ and let $v \in V$. Suppose that $v \neq 0$ and $P(v) = μ \cdot v$. Then $μ = 0$ or $μ = 1$.
>
> > [!proof]
> > - We have $(μ \cdot μ) \cdot v = μ \cdot v$. This follows from `mul_smul`, $P(v) = μ \cdot v$, preservation of scalar multiples, the definition of composition and $P \circ P = P$.
> > - **Claim** (`h2`) $(μ \cdot μ - μ) \cdot v = 0$.
> > 	- Step by step:
> >
> > 	  $$
> > 	  \begin{aligned}
> > 	  & (μ \cdot μ - μ) \cdot v \\
> > 	  &\quad = (μ \cdot μ) \cdot v - μ \cdot v && \text{(by distributivity)} \\
> > 	  &\quad = μ \cdot v - μ \cdot v && \text{(by }(μ \cdot μ) \cdot v = μ \cdot v\text{)} \\
> > 	  &\quad = 0 && \text{(by subtracting a value from itself)}
> > 	  \end{aligned}
> > 	  $$
> >
> > - We split into cases, using the fact that $μ \cdot μ - μ = 0$ or $v = 0$.
> > - Suppose that $μ \cdot μ - μ = 0$ (`h3`).
> > 	- We show that $μ = 0$ or $μ = 1$.
> > 	- We have $μ \cdot (μ - 1) = 0$.
> > 	- Using distributivity and multiplying by 1, it remains to show that $μ \cdot μ - μ = 0$.
> > 	- This is exactly `h3`.
> > 	- We split into cases, using the fact that $μ = 0$ or $μ - 1 = 0$.
> > 	- Suppose that $μ = 0$ (`h4`).
> > 	- We show that $μ = 0$ or $μ = 1$. This follows from $μ = 0$.
> > 	- Suppose that $μ - 1 = 0$ (`h4`).
> > 	- We show that $μ = 0$ or $μ = 1$. This follows from `sub_eq_zero` and $μ - 1 = 0$.
> > - Suppose that $v = 0$ (`h3`).
> > 	- We show that $μ = 0$ or $μ = 1$.
> > 	- We have both $v = 0$ and $v \neq 0$, a contradiction.

> [!theorem] Theorem — **nilpotent\_det\_zero**
> Let $n \in \mathbb{N}$, let $A \in M_{n}(\mathbb{Q})$ and let $k \in \mathbb{N}$. Suppose that ${A}^{k} = 0$, $n > 0$ and $k > 0$. Then $\det(A) = 0$.
>
> > [!proof]
> > - We know that $\operatorname{Fin}(n)$ is nonempty.
> > - Taking the determinant of both sides of ${A}^{k} = 0$, we have $\det({A}^{k}) = \det(0)$ (`h`).
> > - Since $\det({A}^{k}) = {\det(A)}^{k}$ and $\det(0) = 0$ by multiplicativity of the determinant and the determinant of the zero matrix, we have ${\det(A)}^{k} = 0$ (`h`).
> > - This follows from $k > 0$, `pow_eq_zero_iff` and ${\det(A)}^{k} = 0$.
