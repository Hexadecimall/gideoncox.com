"""Ensure streamed tokens arrive promptly and closing the client stops the upstream request."""
import asyncio
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "connector"))
from lma_https import LOOPBACK, forward


class StreamingTest(unittest.IsolatedAsyncioTestCase):
    async def test_stream_and_client_disconnect(self):
        closed = asyncio.get_running_loop().create_future()

        async def model(reader, writer):
            try:
                request = await reader.readline()
                writer.write(b"first token\n")
                await writer.drain()
                closed.set_result((request, await reader.read()))
            finally:
                writer.close()
                await writer.wait_closed()

        backend = await asyncio.start_server(model, LOOPBACK, 0)
        async with backend:
            port = backend.sockets[0].getsockname()[1]
            listener = await asyncio.start_server(lambda r, w: forward(r, w, port), LOOPBACK, 0)
            async with listener:
                reader, writer = await asyncio.open_connection(LOOPBACK, listener.sockets[0].getsockname()[1])
                try:
                    writer.write(b"prompt\n")
                    await writer.drain()
                    self.assertEqual(await asyncio.wait_for(reader.readline(), 2), b"first token\n")
                finally:
                    writer.close()
                    await writer.wait_closed()
                self.assertEqual(await asyncio.wait_for(closed, 2), (b"prompt\n", b""))


if __name__ == "__main__":
    unittest.main()
