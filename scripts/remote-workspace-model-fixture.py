import http.server
import json
import sys


class Model(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        tools = {tool['function']['name'] for tool in request['tools']}
        assert tools == {'read', 'ls', 'find', 'grep'}
        messages = request['messages']
        result = next((message for message in reversed(messages) if message['role'] == 'tool'), None)
        if result is None:
            calls = [{'index': 0, 'id': 'remote-read', 'type': 'function', 'function': {
                'name': 'read', 'arguments': json.dumps({'path': 'remote runtime.txt'})}}]
            delta, reason = {'tool_calls': calls}, 'tool_calls'
        else:
            assert 'Remote runtime canary' in result['content']
            delta, reason = {'content': 'Read confirmed in remote workspace'}, 'stop'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for payload in [{'delta': delta}, {'delta': {}, 'finish_reason': reason}]:
            data = json.dumps({'choices': [{'index': 0, **payload}]})
            self.wfile.write(f'data: {data}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')


server = http.server.HTTPServer(('127.0.0.1', 0), Model)
with open(sys.argv[1], 'w') as port:
    print(server.server_port, file=port)
server.serve_forever()
