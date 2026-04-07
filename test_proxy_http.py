import asyncio
import aiohttp

async def test():
    proxy = "http://127.0.0.1:10809"
    url = "https://www.google.com"
    
    print(f"Testing proxy {proxy}...")
    session = aiohttp.ClientSession()
    try:
        async with session.get(url, proxy=proxy, timeout=10) as resp:
            print(f"Status: {resp.status}")
            print(f"Proxy WORKS!")
    except Exception as e:
        print(f"Error: {e}")
    finally:
        await session.close()

asyncio.run(test())
