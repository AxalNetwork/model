import unittest

from app_dev.pagination import page


class Existing(unittest.TestCase):
    def test_first_page(self):
        self.assertEqual(page([1, 2, 3], 1, 2), [1, 2])

    def test_page_zero_is_refused(self):
        with self.assertRaises(ValueError):
            page([1], 0, 2)
