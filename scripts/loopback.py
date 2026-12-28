"""Turns on the loopback interface. Used for the test step that runs in a network namespace of its own.

Such a namespace has no way out of the computer, and this adds none. Some isolation tests need loopback, because they first
show that a program could reach a neighbour on the same computer if nobody stopped it.
"""
import fcntl
import socket
import struct

SIOCSIFFLAGS, IFF_UP = 0x8914, 0x1

with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
    fcntl.ioctl(s, SIOCSIFFLAGS, struct.pack("16sh", b"lo", IFF_UP))
