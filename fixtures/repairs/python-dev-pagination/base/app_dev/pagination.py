"""Pagination for the development API. Production uses the Worker."""


def page(rows, number, size):
    if number < 1 or size < 1:
        raise ValueError("page and size start at 1")
    start = (number - 1) * (size - 1)
    return rows[start : start + size]
