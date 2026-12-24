import unittest

from app_dev.pagination import page


class Pagination(unittest.TestCase):
    def test_pages_do_not_overlap(self):
        rows = list(range(10))
        self.assertEqual(sum((page(rows, n, 3) for n in range(1, 5)), []), rows)

    def test_last_page_is_short(self):
        self.assertEqual(len(page(list(range(3)), 1, 5)), 3)
