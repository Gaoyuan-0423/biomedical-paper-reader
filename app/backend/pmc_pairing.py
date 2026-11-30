"""Per-instance browser pairing for the two PMC extension operations."""
import hmac
import re
import secrets

from fastapi import Request
from fastapi.responses import JSONResponse, Response

EXTENSION_PATHS = frozenset(('/api/pmc-browser/analyze', '/api/pmc-browser/save'))
EXTENSION_ORIGIN = re.compile(r'chrome-extension://[a-p]{32}')
LOCAL_AUTHORITY = re.compile(r'127\.0\.0\.1:([1-9][0-9]{0,4})')


def enable_pairing(app):
    # The desktop session gate delegates only these exact routes to this guard.
    app.state.pmc_extension_paths = EXTENSION_PATHS
    app.state.pmc_last_save = None
    token = None

    @app.get('/api/pmc-browser/last-save')
    async def last_save():
        marker = app.state.pmc_last_save
        return JSONResponse({'revision': marker[1] if marker else ''}, headers={'Cache-Control': 'no-store'})

    @app.middleware('http')
    async def browser_access(request, call_next):
        if request.url.path not in EXTENSION_PATHS:
            return await call_next(request)
        origin = request.headers.get('origin', '')
        if not LOCAL_AUTHORITY.fullmatch(request.headers.get('host', '')) or (origin and not EXTENSION_ORIGIN.fullmatch(origin)):
            return JSONResponse({'detail': '连接来源无效'}, status_code=403)
        headers = {'Cache-Control': 'no-store', 'Vary': 'Origin'}
        if origin:
            headers['Access-Control-Allow-Origin'] = origin
        if request.method == 'OPTIONS' and origin:
            headers.update({'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type'})
            return Response(status_code=204, headers=headers)
        bearer = request.headers.get('authorization', '').encode('utf-8')
        if request.method != 'POST' or not token or not hmac.compare_digest(bearer, ('Bearer ' + token).encode('ascii')):
            return JSONResponse({'detail': '请在 BioReader 设置中获取当前连接码，然后重新连接插件。'}, status_code=403, headers=headers)
        response = await call_next(request)
        response.headers.update(headers)
        return response

    @app.api_route('/api/pmc-browser/pair', methods=['POST', 'DELETE'])
    async def pair(request: Request):
        nonlocal token
        authority = request.headers.get('host', '')
        match = LOCAL_AUTHORITY.fullmatch(authority)
        origin = request.headers.get('origin')
        if (not match or int(match[1]) > 65535 or request.headers.get('x-bioreader-client') != 'settings'
                or (origin and origin != 'http://' + authority)
                or request.headers.get('sec-fetch-site', '').lower() in {'cross-site', 'same-site'}):
            return JSONResponse({'detail': '请从本机 BioReader 设置连接。'}, status_code=403)
        if request.method == 'DELETE':
            token = None
            return Response(status_code=204, headers={'Cache-Control': 'no-store'})
        if token is None:
            token = secrets.token_hex(32)
        return JSONResponse({'code': f'BR1:{match[1]}:{token}'}, headers={'Cache-Control': 'no-store'})
