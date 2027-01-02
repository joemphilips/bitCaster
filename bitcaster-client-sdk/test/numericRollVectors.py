"""Print the fraction vectors in numericRoll.test.ts."""
from fractions import Fraction as F
from math import ceil, floor

for lo, hi, index, rate, time in [
    (0, 200, 100, 0, 0), (0, 200, 100, 1, -1), (11, 111, 57, -19213, 1000000000),
    (0, 4294967294, 2147483647, 1, 1), (3, 333, 155, 102344, 900000000),
    (1, 444, 111, -50000, -100), (0, 100, 51, -200000, 31536000000)
]:
    carried = index * (1 - F(rate, 10**6) * F(max(time, 0), 31536000000))
    price = 10**6 * (carried - lo) / (hi - lo)
    print([lo, hi, index, rate, time, ceil(price), floor(price)])
for sold, old, new in [(3,300,200), (1,3,2), (5,3,4), (10**8,4294967294,4294967295)]:
    print([sold, old, new, ceil(sold * F(new, old))])
