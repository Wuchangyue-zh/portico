"""PoC 入口：在原 server.main() 外包一层，记录收到的 X-Obot-* 归属头。

只用于 M1 取证（例如本地账号是否带 X-Obot-IDP-Groups），不改业务代码。
网关密钥只记录"是否存在且正确"，不记录值。
"""
import hmac, json, os, sys, time
import uvicorn
from portico_poc.mcp_adapter.server import build_mcp, create_app_from_env

SECRET = os.environ.get("PORTICO_GATEWAY_SECRET", "")

def header_logger(inner):
    async def app(scope, receive, send):
        if scope.get("type") == "http":
            h = {k.decode().lower(): v.decode(errors="replace") for k, v in scope.get("headers", [])}
            rec = {k: v for k, v in h.items() if k.startswith("x-obot-")}
            sec = h.get("x-portico-gateway-secret")
            rec["_gateway_secret"] = "absent" if sec is None else ("ok" if hmac.compare_digest(sec, SECRET) else "WRONG")
            rec["_method"], rec["_path"], rec["_ts"] = scope.get("method"), scope.get("path"), time.strftime("%H:%M:%S")
            print("ATTRIBUTION " + json.dumps(rec, ensure_ascii=False), file=sys.stderr, flush=True)
        await inner(scope, receive, send)
    return app

if __name__ == "__main__":
    mcp = build_mcp(create_app_from_env())
    uvicorn.run(header_logger(mcp.streamable_http_app()),
                host=os.environ.get("PORTICO_HOST", "0.0.0.0"),
                port=int(os.environ.get("PORTICO_PORT", "8099")))
