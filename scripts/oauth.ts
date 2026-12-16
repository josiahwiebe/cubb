// ChatGPT assigns a callback ID per connector when the issuer doesn't advertise RFC 9207.
const chatgptCallbacks = "https://chatgpt.com/connector/oauth/*"

export function parseOAuthCallbacks(value: string) {
  return value.split(",").map((entry) => {
    const uri = entry.trim()
    if (uri === chatgptCallbacks) return uri
    const url = URL.parse(uri)
    if (!url || !uri.startsWith("https://") || url.username || url.password || /[*#]/.test(uri))
      throw new Error(`Use exact HTTPS OAuth callbacks or ${chatgptCallbacks}`)
    return uri
  })
}
