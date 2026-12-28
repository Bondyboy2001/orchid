"""Fibonacci convergence toward the golden ratio (phi).

Press Cmd+R in Orchid to run this script directly in the Run panel.
"""


def fibonacci_sequence(count: int) -> list[int]:
    a, b = 0, 1
    seq = []
    for _ in range(count):
        seq.append(a)
        a, b = b, a + b
    return seq


if __name__ == "__main__":
    seq = fibonacci_sequence(14)
    print("First 14 Fibonacci numbers:", seq)
    for i in range(2, len(seq)):
        ratio = seq[i] / seq[i - 1]
        print(f"F({i:>2}) / F({i - 1:>2}) = {seq[i]:>3} / {seq[i - 1]:>3} = {ratio:.8f}")
