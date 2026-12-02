#!/usr/bin/env python3
"""Serve a loopback LMA endpoint over HTTPS using an existing certificate."""

import argparse
import asyncio
import ssl
from contextlib import suppress


LOOPBACK = "127.0.0.1"


async def copy_stream(reader, writer):
    while data := await reader.read(64 * 1024):
        writer.write(data)
        await writer.drain()


async def forward(client_reader, client_writer, upstream_port):
    writers = [client_writer]
    transfers = []
    try:
        server_reader, server_writer = await asyncio.open_connection(LOOPBACK, upstream_port)
        writers.append(server_writer)
        # Forward both directions immediately so tokens arrive as LMA generates
        # them. Closing the browser request must also close its LMA connection.
        transfers = [
            asyncio.create_task(copy_stream(client_reader, server_writer)),
            asyncio.create_task(copy_stream(server_reader, client_writer)),
        ]
        await asyncio.wait(transfers, return_when=asyncio.FIRST_COMPLETED)
    except OSError:
        pass
    finally:
        for task in transfers:
            task.cancel()
        for writer in writers:
            writer.close()
        await asyncio.gather(*transfers, return_exceptions=True)
        for writer in writers:
            with suppress(OSError, asyncio.TimeoutError):
                await asyncio.wait_for(writer.wait_closed(), timeout=2)


async def serve(args):
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(args.cert, args.key)
    tls.set_alpn_protocols(["http/1.1"])
    server = await asyncio.start_server(
        lambda reader, writer: forward(reader, writer, args.lma_port),
        LOOPBACK, args.port, ssl=tls, ssl_handshake_timeout=10,
    )
    async with server:
        print(f"https://127.0.0.1:{args.port} → http://127.0.0.1:{args.lma_port}", flush=True)
        await server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cert", required=True, help="PEM certificate chain for 127.0.0.1")
    parser.add_argument("--key", required=True, help="matching PEM private key")
    parser.add_argument("--port", type=int, default=8443, help="HTTPS listener port (default 8443)")
    parser.add_argument("--lma-port", type=int, default=8080, help="loopback LMA port (default 8080)")
    args = parser.parse_args()
    if any(port < 1 or port > 65535 for port in (args.port, args.lma_port)):
        parser.error("Ports must be between 1 and 65535.")
    if args.port == args.lma_port:
        parser.error("Choose a different HTTPS listener port from the LMA port.")
    try:
        asyncio.run(serve(args))
    except OSError as error:
        parser.exit(1, f"{parser.prog}: {error}\n")
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
