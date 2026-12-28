> [!definition] Definition — **sumOdds**
> Define $\operatorname{sumOdds} : \mathbb{N} \to \mathbb{N}$ by
>
> $$
> \begin{aligned}
> \operatorname{sumOdds}(0) &= 0 \\
> \operatorname{sumOdds}(n + 1) &= \operatorname{sumOdds}(n) + (2n + 1) && (n \in \mathbb{N})
> \end{aligned}
> $$

> [!theorem] Theorem — **sumOdds\_eq\_sq**
> Let $n \in \mathbb{N}$. Then $\operatorname{sumOdds}(n) = n \cdot n$.
>
> > [!proof]
> > We use induction on $n$.
> >
> > ---
> >
> > **Base case** ($n = 0$)
> > - We show that $\operatorname{sumOdds}(0) = 0 \cdot 0$. This holds by definition.
> >
> > ---
> >
> > **Inductive step** ($n = k + 1$)
> > - Let $k \in \mathbb{N}$. Suppose that $\operatorname{sumOdds}(k) = k \cdot k$ (`ih`).
> > - We show that $\operatorname{sumOdds}(k + 1) = (k + 1) \cdot (k + 1)$.
> > - Using the definition of $\operatorname{sumOdds}$, the induction hypothesis and distributivity, it remains to show:
> >
> >   $$
> >   k \cdot k + (2k + 1) = k \cdot k + k \cdot 1 + 1 \cdot (k + 1)
> >   $$
> >
> > - This follows by integer arithmetic.

> [!example] Result
> `sumOdds 4` gives `16`.

> [!theorem] Theorem — **and\_swap'**
> Let $p, q$ be propositions. Suppose that $p$ and $q$. Then $q$ and $p$.
>
> > [!proof]
> > - We show each part in turn.
> > - We show that $q$. This is part of `h`.
> > - We show that $p$. This is part of `h`.

> [!theorem] Theorem — **or\_swap'**
> Let $p, q$ be propositions. Suppose that $p$ or $q$. Then $q$ or $p$.
>
> > [!proof]
> > - Suppose that $p$ or $q$ (`h`). It remains to show that $q$ or $p$.
> >
> > We split into cases, using the fact that $p$ or $q$.
> >
> > ---
> >
> > **Case** `inl hp`
> > - Suppose that $p$ (`hp`).
> > - We show that $q$ or $p$.
> > - For the second option, it remains to show that $p$.
> > - This is exactly `hp`.
> >
> > ---
> >
> > **Case** `inr hq`
> > - Suppose that $q$ (`hq`).
> > - We show that $q$ or $p$.
> > - For the first option, it remains to show that $q$.
> > - This is exactly `hq`.

> [!theorem] Theorem — **ex**
> Let $n \in \mathbb{N}$. Suppose that there is $k \in \mathbb{N}$ such that $n = 2k$. Then there is $m \in \mathbb{N}$ such that $n \cdot n = 2m$.
>
> > [!proof]
> > - From `h`, we get $k \in \mathbb{N}$. We have $n = 2k$ (`hk`).
> > - Choosing $k \cdot n$, it remains to show that $n \cdot n = 2(k \cdot n)$.
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   n \cdot n &= 2k \cdot n && \text{(by }n = 2k\text{)} \\
> >    &= 2(k \cdot n) && \text{(by associativity)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **shadow**
> Let $n, n_{1} \in \mathbb{N}$. Then there is $m \in \mathbb{N}$ such that $n_{1} < m$ and (for every $m_{1} \in \mathbb{N}$, $m_{1} = m_{1}$).
>
> > [!proof]
> > - Let $n \in \mathbb{N}$. It remains to show that there is $m \in \mathbb{N}$ such that $n < m$ and (for every $m_{1} \in \mathbb{N}$, $m_{1} = m_{1}$).
> > - Choosing $n + 1$, there are 2 things to show.
> > - We show that $n < n + 1$. This follows by integer arithmetic.
> > - We show that for every $m \in \mathbb{N}$, $m = m$.
> > 	- Let $m \in \mathbb{N}$. It remains to show that $m = m$.
> > 	- This holds by definition.

> [!theorem] Theorem — **cal**
> Let $a, b, c \in \mathbb{N}$. Suppose that $a = b$ and $b = c$. Then $a = c$.
>
> > [!proof]
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   a &= b && \text{(by }\texttt{h}\text{)} \\
> >    &= c && \text{(by }b = c\text{)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **hav**
> Let $a, b \in \mathbb{N}$. Suppose that $a \le b$. Then $a \le b + 1$.
>
> > [!proof]
> > - **Claim** (`h1`) $b \le b + 1$.
> >
> >   *This follows by integer arithmetic.*
> > - From $a \le b$, $b \le b + 1$ and transitivity, we have $a \le b + 1$ (`h2`).
> > - This is exactly `h2`.

> [!theorem] Theorem — **byc**
> Let $p$ be a proposition. Suppose that $p$ is decidable. Then $p$ or $\neg p$.
>
> > [!proof]
> > - We consider two cases.
> > - Suppose that $p$ (`h`).
> > 	- We show that $p$ or $\neg p$.
> > 	- For the first option, it remains to show that $p$.
> > 	- We already have this.
> > - Suppose that $\neg p$ (`h`).
> > 	- We show that $p$ or $\neg p$.
> > 	- For the second option, it remains to show that $\neg p$.
> > 	- We already have this.

> [!theorem] Theorem — **unf**
> Let $a, b \in \mathbb{N}$. Then $a = b$ or $a \neq b$.
>
> > [!proof]
> > - We split into cases, using the fact that $a < b$ or $a \ge b$.
> > - Suppose that $a < b$ (`h`).
> > 	- We show that $a = b$ or $a \neq b$.
> > 	- For the second option, it remains to show that $a \neq b$.
> > 	- This follows by integer arithmetic.
> > - Suppose that $a \ge b$ (`h`).
> > 	- We show that $a = b$ or $a \neq b$. This follows by integer arithmetic.

> [!theorem] Theorem — **nn**
> Let $p$ be a proposition. Then it is not the case that ($p$ and $\neg p$).
>
> > [!proof]
> > - Suppose for contradiction that $p$ and $\neg p$ (`h`).
> > - We have both $p$ and $\neg p$, a contradiction.

> [!theorem] Theorem — **term**
> Let $p$ be a proposition. Suppose that $p$. Then $p$.
>
> > [!proof]
> > - This is exactly `h`.

> [!theorem] Theorem — **simpat**
> Let $a, b \in \mathbb{N}$. Suppose that $a + 0 = b$. Then $a = b$.
>
> > [!proof]
> > - Simplifying, we have $a = b$ (`h`).
> > - This is exactly `h`.

> [!theorem] Theorem — **spl**
> Let $n \in \mathbb{N}$. Then:
>
> $$
> \begin{cases} 1 & \text{if } n = 0 \\ 2 & \text{otherwise} \end{cases} > 0
> $$
>
> > [!proof]
> > - Splitting into cases, each follows by integer arithmetic.

> [!theorem] Theorem — **cas**
> Let $n \in \mathbb{N}$. Suppose that $n \neq 0$. Then there is $k \in \mathbb{N}$ such that $n = k + 1$.
>
> > [!proof]
> > - We split $n$ into cases.
> > - Suppose that $0 \neq 0$ (`h`).
> > - We show that there is $k \in \mathbb{N}$ such that $0 = k + 1$.
> > - The assumptions contradict each other, so this case can't happen.
> > - Let $m \in \mathbb{N}$. Suppose that $m + 1 \neq 0$ (`h`).
> > - We show that there is $k \in \mathbb{N}$ such that $m + 1 = k + 1$. Choosing $m$ works.

> [!theorem] Theorem — **both**
> Let $a \in \mathbb{N}$. Then $a < a + 1$ and $a < a + 2$.
>
> > [!proof]
> > - Splitting this into its parts, each follows by integer arithmetic.

> [!theorem] Theorem — **nxt**
> Let $p, q$ be propositions. Suppose that $p$ and $q$. Then $p$ and $q$.
>
> > [!proof]
> > - We show each part in turn.
> > - We show that $p$. This is exactly `hp`.
> > - We show that $q$. This is exactly `hq`.

> [!proof] Example
> - Let $x \in \mathbb{N}$.
> - We show that $x + 0 = x$.
> - By definition, it remains to show that $x = x$.
> - This holds by definition.

> [!theorem] Theorem — **many**
> Let $a, b \in \mathbb{N}$. Suppose that $a = b$. Then ($a = b$ and $b = a$) and $a \le b$.
>
> > [!proof]
> > - We show each part in turn.
> > - We show that $a = b$.
> > - `all_goals omega`, on all 3 things left to show, proves them all.

> [!theorem] Theorem — **oldind**
> Let $n \in \mathbb{N}$. Then $0 + n = n$.
>
> > [!proof]
> > - We use induction on $n$.
> > - We show that $0 + 0 = 0$. This holds by definition.
> > - Let $k \in \mathbb{N}$. Suppose that $0 + k = k$ (`ih`).
> > - We show that $0 + (k + 1) = k + 1$.
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   0 + (k + 1) &= 0 + k + 1 && \text{(by associativity)} \\
> >    &= k + 1 && \text{(by }0 + k = k\text{)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **em**
> Let $p$ be a proposition. Suppose that we have a contradiction. Then $p$.
>
> > [!proof]
> > - No case of `h` is possible, so there is nothing to show.

> [!theorem] Theorem — **exf**
> Let $p$ be a proposition and let $a \in \mathbb{N}$. Suppose that $a < a$. Then $p$.
>
> > [!proof]
> > - It remains to find a contradiction.
> > - This follows by integer arithmetic.

> [!theorem] Theorem — **opn**
> Suppose that for every $n \in \mathbb{N}$, there is $m \in \mathbb{N}$ such that $m > n$. Then the trivial statement holds.
>
> > [!proof]
> > - Suppose that for every $n \in \mathbb{N}$, there is $m \in \mathbb{N}$ such that $m > n$. It remains to show that the trivial statement holds.
> > - This is immediate.

> [!theorem] Theorem — **sub**
> Let $a, b \in \mathbb{N}$. Suppose that $a = b$. Then $b = a$.
>
> > [!proof]
> > - Substituting $a = b$, it remains to show that $a = a$.
> > - This holds by definition.

> [!theorem] Theorem — **cc**
> Let $a, b, c, d \in \mathbb{N}$. Suppose that $a = b$, $b = c$ and $c = d$. Then $a = d$.
>
> > [!proof]
> > - Step by step:
> >
> >   $$
> >   \begin{aligned}
> >   a &= b && \text{(by }\texttt{h}\text{)} \\
> >    &= c && \text{(by }\texttt{h2}\text{)} \\
> >    &= d && \text{(by integer arithmetic)}
> >   \end{aligned}
> >   $$

> [!theorem] Theorem — **fst**
> Let $n \in \mathbb{N}$. Then $n = n$.
>
> > [!proof]
> > - This follows by `first | omega | rfl`.

> [!theorem] Theorem — **idk**
> Let $p, q$ be propositions. Suppose that (if $p$, then $q$) and $p$. Then $q$.
>
> > [!proof]
> > - Using `h`, it remains to show that $p$.
> > - `skip` changes nothing.
> > - This is exactly `hp`.

> [!theorem] Theorem — **suf**
> Let $a \in \mathbb{N}$. Then $a < a + 2$.
>
> > [!proof]
> > - By integer arithmetic, it suffices to show that $a < a + 1$.
> > - This follows by integer arithmetic.

> [!theorem] Theorem — **ad**
> Let $a \in \mathbb{N}$. Then $a = a$.
>
> > [!proof]
> > **Not proven: the file leaves this out.**

> [!theorem] Theorem — **unq**
> Let $f : \mathbb{N} \to \mathbb{N}$ and let $P : \mathbb{N} \to \text{Prop}$ be a predicate. Suppose that (for all $x, y \in \mathbb{N}$, if $f(x) = f(y)$, then $x = y$) and (it is not the case that (for every $n \in \mathbb{N}$, $P(n)$)). Let $x \in \mathbb{N}$. Then $f(x) = f(x)$.
>
> > [!proof]
> > - This is proved directly by `fun _ => rfl`.

> [!definition] Definition — **Point**
> $\operatorname{Point}$ consists of:
> - $x \in \mathbb{N}$.
> - $y \in \mathbb{N}$.
> - $\operatorname{pos}$: a proof that $x > 0$.

> [!definition] Definition — **Shape**
> Let $α$ be a type. $\operatorname{Shape}(α)$ consists of:
> - a function $\operatorname{area} : α \to \mathbb{N}$.

> [!definition] Definition — **Tree**
> Let $α$ be a type. $\operatorname{Tree}(α)$ is the type whose elements are:
> - $\operatorname{leaf}$.
> - $\operatorname{node}$, built from an element of $\operatorname{Tree}(α)$, an element of $α$ and an element of $\operatorname{Tree}(α)$.

> [!definition] Definition — **Tree.size**
> Let $α$ be a type. Define:
>
> $$
> \operatorname{Tree.size} : \operatorname{Tree}(α) \to \mathbb{N}
> $$
>
> by
>
> $$
> \begin{aligned}
> \operatorname{Tree.size}(\operatorname{Tree.leaf}) &= 0 \\
> \operatorname{Tree.size}(\operatorname{Tree.node}(l, a, r)) &= \operatorname{Tree.size}(l) + 1 + \operatorname{Tree.size}(r) && (l \in \operatorname{Tree}(α),\ a \in α,\ r \in \operatorname{Tree}(α))
> \end{aligned}
> $$

> [!definition] Definition — **Even**
> The predicate $\operatorname{Even}$ holds exactly when these rules give it:
> - `zero`: $\operatorname{Even}(0)$.
> - `step`: Let $n \in \mathbb{N}$. Suppose that $\operatorname{Even}(n)$. Then $\operatorname{Even}(n + 2)$.

> [!definition] Definition — **double**
> Define $\operatorname{double} : \mathbb{N} \to \mathbb{N}$ by
>
> $$
> \begin{aligned}
> \operatorname{double}(n) &= n + n
> \end{aligned}
> $$

> [!definition] Definition — **five**
> Define $\operatorname{five} : \mathbb{N}$ by
>
> $$
> \begin{aligned}
> \operatorname{five} &= 5
> \end{aligned}
> $$

> [!definition] Definition — **IsBig**
> Let $n \in \mathbb{N}$. We say $\operatorname{IsBig}(n)$ when $n > 100$ and ($n < 1000$ or $n = 5000$).

> [!definition] Definition — **instShapeNat**
> ```lean
> instance : Shape Nat where
>   area n := n
> ```

> [!definition] Definition — **instAddPoint**
> ```lean
> instance : Add Point := ⟨fun a b => ⟨a.x + b.x, a.y, Nat.add_pos_left a.pos _⟩⟩
> ```

> [!axiom] Axiom — **magic**
> Let $n \in \mathbb{N}$. Suppose that $\operatorname{IsBig}(n)$. Then $\operatorname{Even}(n)$.
>
> **Assumed, not proven.**

> [!theorem] Theorem — **useMagic**
> Let $n \in \mathbb{N}$. Suppose that $\operatorname{IsBig}(n)$. Then $\operatorname{Even}(n)$.
>
> > [!proof]
> > **This rests on what the file assumes: `Foo.magic`.**
> > - This follows from $\operatorname{IsBig}(n)$ and `magic`.

> [!theorem] Theorem — **todo**
> Let $n \in \mathbb{N}$. Then $n = n + 0$.
>
> > [!proof]
> > **Not proven: the file leaves this out.**

> [!theorem] Theorem — **todo2**
> Let $n \in \mathbb{N}$. Then $n = n + 0$.
>
> > [!proof]
> > **Not proven: `have h : n = n := sorry`**
> > - We have $n = n$ (`h`).
> > - This holds by definition.

> [!theorem] Theorem — **uses**
> Let $n \in \mathbb{N}$. Then $n = n + 0$.
>
> > [!proof]
> > **This rests on something not proven (sorry).**
> > - This follows from `todo`.

> [!theorem] Theorem — **mixed**
> Let $a, b, c$ be propositions. Then ($a$ and ($b$ or $c$)) if and only if (($a$ and $b$) or ($a$ and $c$)).
>
> > [!proof]
> > - We show each part in turn.
> > - We show that if ($a$ and ($b$ or $c$)), then ($a$ and $b$) or ($a$ and $c$).
> > 	- There are 2 things to show.
> > 	- Suppose that $a$ (`ha`). Suppose that $b$ (`hb`).
> > 	- We show that ($a$ and $b$) or ($a$ and $c$). This follows from $a$ and $b$.
> > 	- Suppose that $a$ (`ha`). Suppose that $c$ (`hc`).
> > 	- We show that ($a$ and $b$) or ($a$ and $c$). This follows from $a$ and $c$.
> > - We show that if (($a$ and $b$) or ($a$ and $c$)), then $a$ and ($b$ or $c$).
> > 	- Suppose that ($a$ and $b$) or ($a$ and $c$) (`h`). It remains to show that $a$ and ($b$ or $c$).
> > 	- This follows by `match h with | .inl ⟨ha, hb⟩ => exact ⟨ha, .inl hb⟩ | .inr ⟨ha, hc⟩ => exact ⟨ha, .inr hc⟩`.

> [!definition] Definition — **fact**
> Define $\operatorname{fact} : \mathbb{N} \to \mathbb{N}$ by
>
> $$
> \begin{aligned}
> \operatorname{fact}(0) &= 1 \\
> \operatorname{fact}(n + 1) &= (n + 1) \cdot \operatorname{fact}(n) && (n \in \mathbb{N})
> \end{aligned}
> $$

> [!definition] Definition — **ev**
> Define $\operatorname{ev} : \mathbb{N} \to \operatorname{Bool}$ by
>
> $$
> \begin{aligned}
> \operatorname{ev}(0) &= \operatorname{true} \\
> \operatorname{ev}(n + 1) &= \operatorname{od}(n) && (n \in \mathbb{N})
> \end{aligned}
> $$

> [!definition] Definition — **od**
> Define $\operatorname{od} : \mathbb{N} \to \operatorname{Bool}$ by
>
> $$
> \begin{aligned}
> \operatorname{od}(0) &= \operatorname{false} \\
> \operatorname{od}(n + 1) &= \operatorname{ev}(n) && (n \in \mathbb{N})
> \end{aligned}
> $$

> [!theorem] Theorem — **fact\_pos**
> Let $n \in \mathbb{N}$. Then $\operatorname{fact}(n) > 0$.
>
> > [!proof]
> > - This is proved directly by `| 0 => … | n+1 => …`.
> > - We show that $\operatorname{fact}(0) > 0$. This follows by direct calculation.
> > - Let $n \in \mathbb{N}$.
> > - We show that $\operatorname{fact}(n + 1) > 0$.
> > - Simplifying using the definition of $\operatorname{fact}$, it remains to show that $(n + 1) \cdot \operatorname{fact}(n) > 0$.
> > - This follows from `Nat.succ_pos`, `fact_pos` applied to $n$ and `Nat.mul_pos`.

```lean
macro "mytac" : tactic => `(tactic| omega)
```

> [!theorem] Theorem — **my**
> Let $a \in \mathbb{N}$. Then $a < a + 1$.
>
> > [!proof]
> > - This follows by `mytac`.

> [!definition] Definition — **cls**
> Define $\operatorname{cls} : \mathbb{N} \to \operatorname{String}$ by
>
> $$
> \begin{aligned}
> \operatorname{cls}(n) &= \begin{cases} \text{"small"} & \text{if } n < 5 \\ \text{"big"} & \text{otherwise} \end{cases}
> \end{aligned}
> $$

> [!example] Result
> `fact 5` gives `120`.

> [!example] Result
> `IO.println "hi"` gives `hi`.

```lean
#check fact_pos
```

`Foo.fact_pos (n : Nat) : 0 < fact n`

> [!definition] Definition — **loop**
> Define $\operatorname{loop} : \mathbb{N} \to \mathbb{N}$. Lean keeps no equations for it.

> [!definition] Definition — **poly**
> Let $β$ be a type. Suppose that $\operatorname{Inhabited}(β)$. Define:
>
> $$
> \operatorname{poly} : (β \to \mathbb{N}) \to \operatorname{List}(β) \to \mathbb{N}
> $$
>
> by
>
> $$
> \begin{aligned}
> \operatorname{poly}(f, \operatorname{xs}) &= f(\operatorname{List.headD}(\operatorname{xs}, \operatorname{default}))
> \end{aligned}
> $$

> [!theorem] Theorem — **neg\_int**
> Let $x \in \mathbb{Z}$. Suppose that $x = -3$. Then $x + 3 = 0$.
>
> > [!proof]
> > - This follows by integer arithmetic.

> [!theorem] Theorem — **list\_lit**
> $$
> \operatorname{List.length}([1, 2, 3]) = 3
> $$
>
> > [!proof]
> > - This holds by definition.

> [!theorem] Theorem — **not\_in\_list**
> Let $x \in \mathbb{N}$ and let $\operatorname{xs} \in \operatorname{List}(\mathbb{N})$. Suppose that $x \notin \operatorname{xs}$. Then $x \notin \operatorname{xs}$.
>
> > [!proof]
> > - This is exactly `h`.

> [!theorem] Theorem — **inj\_eq**
> Let $f : \mathbb{N} \to \mathbb{N}$. Suppose that $f$ is injective. Let $a, b \in \mathbb{N}$. Suppose that $f(a) = f(b)$. Then $a = b$.
>
> > [!proof]
> > - This follows from the fact that $f$ is injective and $f(a) = f(b)$.

> [!theorem] Theorem — **sub\_zero**
> Let $n_{1} \in \mathbb{N}$. Then $n_{1} + 0 = n_{1}$.
>
> > [!proof]
> > - This follows from adding zero.

> [!theorem] Theorem — **simpa\_use**
> Let $a, b \in \mathbb{N}$. Suppose that $a + 0 = b$. Then $a = b$.
>
> > [!proof]
> > - This follows by simplifying with $a + 0 = b$.

> [!theorem] Theorem — **ext\_fun**
> Let $f, g : \mathbb{N} \to \mathbb{N}$. Suppose that for every $x \in \mathbb{N}$, $f(x) = g(x)$. Then $f = g$.
>
> > [!proof]
> > - Comparing pointwise, let $x \in \mathbb{N}$. It remains to show that $f(x) = g(x)$.
> > - This follows from `h` applied to $x$.

> [!theorem] Theorem — **by\_grind**
> Let $a, b \in \mathbb{N}$. Suppose that $a = b$. Then $a + 1 = b + 1$.
>
> > [!proof]
> > - This follows by automated reasoning.
