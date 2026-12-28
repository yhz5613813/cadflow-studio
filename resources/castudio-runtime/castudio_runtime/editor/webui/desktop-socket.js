// The packaged editor uses only JSON messages. Leave the native socket intact in a normal browser.
if (location.protocol === 'coserve-cad:' && location.host === 'studio') {
  const NativeSocket = window.WebSocket
  const endpoint = new URL('./ws', location.href)
  class EditorSocket {
    readyState = NativeSocket.CONNECTING
    controller = new AbortController()
    pending = Promise.resolve()
    headers = { 'x-cad-editor': '1' }

    constructor() {
      this.receive().catch(() => this.close())
    }

    async receive() {
      const response = await fetch(endpoint, { headers: this.headers, signal: this.controller.signal })
      if (!response.ok) return this.close()
      let buffer = ''
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop()
        for (const line of lines) {
          if (this.readyState === NativeSocket.CLOSED) return
          if (this.readyState === NativeSocket.CONNECTING) {
            this.headers['x-cad-session'] = line
            this.readyState = NativeSocket.OPEN
            this.onopen?.()
          } else this.onmessage?.({ data: JSON.parse(line) })
        }
      }
      this.close()
    }

    send(body) {
      this.pending = this.pending.then(async () => {
        const response = await fetch(endpoint, { method: 'POST', headers: this.headers, body, signal: this.controller.signal })
        if (!response.ok) this.close()
      }).catch(() => this.close())
    }

    close() {
      if (this.readyState === NativeSocket.CLOSED) return
      this.readyState = NativeSocket.CLOSED
      this.controller.abort()
      if (this.headers['x-cad-session']) void fetch(endpoint, { method: 'DELETE', headers: this.headers }).catch(() => {})
      this.onclose?.()
    }
  }
  window.WebSocket = new Proxy(NativeSocket, {
    construct(target, args) {
      const url = new URL(args[0], location.href)
      if (url.protocol === 'ws:' && url.host === location.host && url.pathname === endpoint.pathname) return new EditorSocket()
      return Reflect.construct(target, args)
    },
  })
}
