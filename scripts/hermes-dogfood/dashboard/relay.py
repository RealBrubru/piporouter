# Forwards one IPv4 loopback port to the private socket of the Dashboard container.
import asyncio
import sys

async def handler(reader, writer):
    try:
        peer, upstream = await asyncio.open_unix_connection(sys.argv[1])
    except OSError:
        writer.close()
        return
    async def copy(source, target):
        try:
            while data := await source.read(65536):
                target.write(data)
                await target.drain()
            if target.can_write_eof():
                target.write_eof()
        except OSError:
            pass
    await asyncio.gather(copy(reader, upstream), copy(peer, writer))
    for stream in (writer, upstream):
        stream.close()

async def main():
    server = await asyncio.start_server(handler, "127.0.0.1", int(sys.argv[2]))
    print("http://127.0.0.1:" + str(server.sockets[0].getsockname()[1]), flush=True)
    async with server:
        await server.serve_forever()

asyncio.run(main())
