/**
 * 三个路由共用的壳：读 body、发 JSON、报错怎么变成状态码。
 *
 * 【为什么单独一份】以前三个 `webServer.register` 各自写了一遍
 * "`for await` 收 chunk → `JSON.parse` → try/catch → `writeHead`"，
 * 三处的出错码还不一样（500 / 400 / 400）。加第四个路由时只能挑一份抄 ——
 * 抄哪份都不对，因为没人说得清哪份是对的。
 *
 * 现在的约定：
 *   · handler 返回什么就发什么（对象 → JSON 200）
 *   · 要发别的（图片字节、别的状态码）就返回 `raw(...)`
 *   · 抛 `HttpError` → 用它带的状态码；抛别的 → 500（那是我们自己的 bug）
 *
 * 浏览器那边的对应物是 `src/client/net.js`，两边约定好错误体一律是 `{error: string}`。
 */

/** host 半三个路由的公共前缀。改这里要连着改 `src/client/net.js` 的 `API`。 */
export const API = '/plugins/dsh-chat-tree'

// ===== 信任围栏 =====
//
// 新版 WebServer 在调用 handler 前做准入，第三个参数是已认证的 Peer。
// 对话预览和写操作都只允许所有者访问。旧版没有这个参数，仍须委托
// connection 检查来源和凭据，不能仅凭请求来自本机放行。

/** POST body 上限。形状数据只有几十字节，64 KiB 已经宽得离谱，纯粹是防喂爆内存。 */
export const MAX_BODY_BYTES = 64 * 1024

/**
 * 问宿主的 connection 服务：这个请求该不该被拒。
 *
 * 单独抽出来是为了**离线测试能替**：测试里没有真的 connection 服务，塞个假的就能跑。
 * @param ctx - 插件 context
 * @param req - Node 请求
 * @param [peer] - 新版 WebServer 传入的身份
 * @returns 该回的状态码；放行则 undefined
 */
export function rejectionOf(ctx, req, peer) {
	if (peer !== undefined) return ownerRejection(peer)

	const connection = Reflect.get(ctx, 'connection')
	if (typeof connection?.requestRejection === 'function') return connection.requestRejection(req)
	if (typeof connection?.admit !== 'function') return 503

	const admission = connection.admit(req)
	if (admission?.rejection !== undefined) return admission.rejection
	return ownerRejection(admission?.peer)
}

function ownerRejection(peer) {
	if (!peer?.principal?.kind) return 503
	return peer.principal.kind === 'owner' ? undefined : 403
}

/** 带状态码的错误。handler 想回 4xx 就抛它，别自己写 res。 */
export class HttpError extends Error {
	/**
	 * @param status - HTTP 状态码
	 * @param message - 给用户看的一句话，会原样放进 `{error}`
	 */
	constructor(status, message) {
		super(message)
		this.status = status
	}
}

/**
 * 不是 JSON 的答复（现在只有图片）。
 * @param headers - 响应头
 * @param body - Buffer
 * @returns 一个 handler 可以直接返回的东西
 */
export function raw(headers, body) {
	return { __raw: true, headers, body }
}

/**
 * 回一段 JSON。
 * @param res - Node 响应
 * @param status - HTTP 状态码
 * @param value - 序列化后发出去的东西
 */
export function json(res, status, value) {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
	res.end(JSON.stringify(value))
}

/**
 * 把请求体读成 JSON。空 body 当成 `{}`。
 *
 * ⚠️ 必须**边收边数**、超了当场停。以前是 `for await` 一路 push 到底再 parse ——
 * 那等于把对面发多少就吃多少，一条 `curl -T /dev/zero` 就能把 dsh 喂死。
 * 数完再判没有意义：内存那时已经吃进去了。
 * @param req - Node 请求
 * @returns 解析出来的东西
 */
async function readJson(req) {
	const chunks = []
	let size = 0
	for await (const chunk of req) {
		size += chunk.length
		if (size > MAX_BODY_BYTES) throw new HttpError(413, `请求体超过 ${MAX_BODY_BYTES} 字节`)
		chunks.push(chunk)
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
	} catch {
		throw new HttpError(400, '请求体不是合法 JSON')
	}
}

/**
 * 注册一个路由。
 *
 * @param ctx - 插件 context
 * @param path - `API` 之后那一段，比如 `/outlines`
 * @param handlers - `{GET, POST}`，签名都是 `({query, body}) => 答复`；
 *                   没登记的方法一律 405
 * @returns 交给 `ctx.effect` 的注册动作
 */
export function route(ctx, path, handlers) {
	return ctx.effect(
		() =>
			ctx.webServer.register({
				kind: 'exact',
				path: `${API}${path}`,
				handler: async (req, res, peer) => {
					try {
						const method = req.method === undefined ? 'GET' : req.method.toUpperCase()
						const run = handlers[method]
						if (run === undefined) throw new HttpError(405, `${path} 不支持 ${method}`)

						// 闸一：宿主的鉴权围栏（Host/Origin + 登录 cookie）。
						// 放在 405 之后是有意的：方法都不对的请求没必要惊动鉴权。
						const rejection = rejectionOf(ctx, req, peer)
						if (rejection !== undefined) {
							if (rejection === 503) throw new HttpError(503, '宿主鉴权服务不可用，请检查 dsh 和插件版本是否兼容。')
							throw new HttpError(
								rejection,
								rejection === 401
									? '没有登录凭据。局域网访问要走 /remote 通道，见 src/client/net.js。'
									: `请求被宿主的信任围栏拒绝（${rejection}）。` +
											'请确认使用所有者身份访问；走隧道或反代时还需检查 trustedHosts。',
							)
						}

						if (method === 'POST') {
							// 闸二：只收 application/json。跨站已经被上面那道闸挡了，
							// 这条纯粹是"别把不是 JSON 的东西喂进 JSON.parse"。
							const kind = String(req.headers?.['content-type'] || '')
							if (kind.length > 0 && !/^application\/json\b/i.test(kind)) {
								throw new HttpError(415, `POST 只收 application/json，收到「${kind}」`)
							}
						}
						// URL 要一个 base 才能解析，随便给一个不会被访问到的
						const url = new URL(req.url || '/', 'http://dsh.invalid')
						const answer = await run({
							query: url.searchParams,
							body: method === 'POST' ? await readJson(req) : undefined,
						})
						if (answer !== null && typeof answer === 'object' && answer.__raw === true) {
							res.writeHead(200, answer.headers)
							return res.end(answer.body)
						}
						return json(res, 200, answer)
					} catch (error) {
						// 自己抛的 HttpError 是"说好的失败"，别的都是 bug —— 后者报 500，
						// 好在浏览器控制台里一眼分得出是"你传错了"还是"我写错了"
						const status = error instanceof HttpError ? error.status : 500
						return json(res, status, { error: String((error && error.message) || error) })
					}
				},
			}),
		`dsh-chat-tree: ${path}`,
	)
}
