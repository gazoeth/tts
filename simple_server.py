import asyncio
from aiohttp import web
import jwt
import datetime

# JWT 密钥 (开发用)
JWT_SECRET = "dev-secret-key-change-in-production"

async def health(request):
    return web.json_response({"status": "ok"})

async def dev_token(request):
    """开发模式快捷登录"""
    # 创建访问 token
    access_payload = {
        "sub": "dev-user-id",
        "plan": "pro",
        "iat": datetime.datetime.utcnow(),
        "exp": datetime.datetime.utcnow() + datetime.timedelta(days=30),
        "type": "access"
    }
    access_token = jwt.encode(access_payload, JWT_SECRET, algorithm="HS256")
    
    # 创建 WS token
    ws_payload = {
        "sub": "dev-user-id",
        "plan": "pro",
        "iat": datetime.datetime.utcnow(),
        "exp": datetime.datetime.utcnow() + datetime.timedelta(hours=1),
        "type": "ws"
    }
    ws_token = jwt.encode(ws_payload, JWT_SECRET, algorithm="HS256")
    
    return web.json_response({
        "user_id": "dev-user-id",
        "email": "dev@test.local",
        "plan": "pro",
        "access_token": access_token,
        "ws_token": ws_token,
        "expires_in": 3600,
        "_note": "DEV ONLY"
    })

async def test_page(request):
    return web.Response(text="""
    <!DOCTYPE html>
    <html>
    <head><title>Backend Test</title></head>
    <body>
        <h1>Backend is running!</h1>
        <button onclick="test()">Test /dev-token</button>
        <div id="result"></div>
        <script>
            async function test() {
                try {
                    const resp = await fetch('/dev-token');
                    const data = await resp.json();
                    document.getElementById('result').innerHTML = 
                        '<pre>' + JSON.stringify(data, null, 2) + '</pre>';
                } catch(e) {
                    document.getElementById('result').innerText = 'Error: ' + e;
                }
            }
        </script>
    </body>
    </html>
    """, content_type='text/html')

app = web.Application()
app.router.add_get('/health', health)
app.router.add_get('/dev-token', dev_token)
app.router.add_get('/test', test_page)

if __name__ == '__main__':
    print("Starting server on port 8766...")
    web.run_app(app, host='0.0.0.0', port=8766, print=None)
