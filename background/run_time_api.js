//向当前tab发送请求
function sendMessageToNowTabs(sendInfoObj,callBack) {
	chrome.tabs.query({active:true, currentWindow:true}, function (tab) {//获取当前tab
		if (tab[0] != undefined) {
			var gettingAllFrames = chrome.webNavigation.getAllFrames({tabId: tab[0].id},function(frames) {
				sendMessageAction(tab[0].id,sendInfoObj,callBack,frames);
			});
		}
	});
}

function sendMessageAction(tabId,sendInfoObj,callBack,frames,reTryTimes) {
	if(frames != undefined) {
		this.allFrames = frames;
		this.response = undefined;
	}

	if(reTryTimes === undefined) {
		if(sendInfoObj && sendInfoObj.info && sendInfoObj.info.param && sendInfoObj.info.param.reTryTimes > 0) {
			var reTryTimes = sendInfoObj.info.reTryTimes;			
		}else{
			var reTryTimes = 1;			
		}
	}

	chrome.tabs.sendMessage(tabId, sendBeforeClean(sendInfoObj),{frameId: 0}, function(msg) {
		if((!msg || (msg && sendInfoObj && sendInfoObj.info && sendInfoObj.info.param && sendInfoObj.info.param.notJump && msg.id !== undefined)) && reTryTimes > 0) {
			//retry after 1 min
			setTimeout(function(){
				sendMessageAction(tabId,sendInfoObj,callBack,frames,--reTryTimes);
			},1000);
		}else{
			if(callBack) {
				callBack(msg);
			}
		}
	}.bind(this));
}

function sendBeforeClean(sendInfoObj) {
	sendInfoObjNew = JSON.parse(JSON.stringify(sendInfoObj));
	if(sendInfoObjNew['info'] && sendInfoObjNew['info']['results']) {
		delete sendInfoObjNew['info']['results'];
	}

	if(sendInfoObjNew['info'] && sendInfoObjNew['info']['param'] && sendInfoObjNew['info']['param']['sub']) {
		sendInfoObjNew['info']['param']['sub'].forEach(function(sub) {
			if(sub['results']) {
				delete sub['results'];
			}
		});
	}

	return sendInfoObjNew;
}

//向指定tab发送请求
function sendMessageToTabs(tab,sendInfoObj,callBack) {
	var gettingAllFrames = chrome.webNavigation.getAllFrames({tabId: tab.id},function(frames) {
		sendMessageAction(tab.id,sendInfoObj,callBack,frames);
	});
}

// ── 网络层真实请求头缓存（通用：读取站点 Service Worker / WAF 注入的请求头）──
// CDP 页面级 Network.requestWillBeSent 看到的是 SW 改写前的头；站点 SW 加到请求上的头
// （例如 vcg 的 wt/sw-token、mwaap_*、m-y5xqvj1dn）只有网络层的 webRequest.onBeforeSendHeaders
// （带 extraHeaders）才看得到。这里按 host 缓存最近若干条“值得参考”的最终请求头，
// getRequestHeaders 动作在返回前合并这些头；不硬编码站名/头名，任何 WAF 注入头都能被带到。
window.__wireRequestHeaders = window.__wireRequestHeaders || {};
window.__wireHeaderStandardNames = {
	'user-agent':1,'accept':1,'accept-encoding':1,'accept-language':1,'accept-charset':1,'cookie':1,'referer':1,'origin':1,
	'cache-control':1,'pragma':1,'priority':1,'content-type':1,'content-length':1,'connection':1,'host':1,'upgrade':1,
	'upgrade-insecure-requests':1,'dnt':1,'te':1,'if-none-match':1,'if-modified-since':1,'range':1,'x-requested-with':1,
	'sec-fetch-site':1,'sec-fetch-mode':1,'sec-fetch-dest':1,'sec-fetch-user':1,'sec-fetch-storage-access':1,
	'sec-ch-ua':1,'sec-ch-ua-mobile':1,'sec-ch-ua-platform':1,'sec-ch-ua-platform-version':1,'sec-ch-ua-full-version':1,
	'sec-ch-ua-arch':1,'sec-ch-ua-model':1,'sec-ch-ua-bitness':1,'sec-ch-ua-full-version-list':1,'sec-ch-ua-wow64':1,
	'sec-purpose':1,'viewport-width':1,'device-memory':1,'downlink':1,'ect':1,'rtt':1
};
window.__wireCaptureHeaders = function(details) {
	try {
		if(!details || !details.url || !/^https?:/i.test(details.url)) {
			return ;
		}
		var u = new URL(details.url);
		var host = (u.hostname || '').toLowerCase();
		if(!host) {
			return ;
		}
		var src = details.requestHeaders || [];
		var headers = [];
		var extraNames = [];
		for(var i = 0; i < src.length; i++) {
			var h = src[i];
			if(!h || !h.name) continue;
			var lname = String(h.name).toLowerCase();
			// hop-by-hop / 请求体相关头不缓存（不适合跨 URL 复用）
			if(lname === 'host' || lname === 'content-length' || lname === 'content-type' || lname === 'connection' || lname === 'transfer-encoding' || lname === 'upgrade') {
				continue;
			}
			headers.push({ 'name': String(h.name), 'value': String(h.value === undefined ? '' : h.value) });
			if(!window.__wireHeaderStandardNames[lname]) {
				extraNames.push(String(h.name));
			}
		}
		if(!headers.length) {
			return ;
		}
		var type = String(details.type || '');
		var tabId = (details.tabId === undefined || details.tabId === null) ? -1 : parseInt(details.tabId, 10);
		// 只缓存有价值的两类：①带非标准头（WAF/SW 注入）②SW 发起（tabId<0）或 xhr/fetch 类型
		var worth = extraNames.length > 0 || tabId < 0 || type === 'xmlhttprequest' || type === 'other';
		if(!worth) {
			return ;
		}
		var entry = {
			'url': details.url, 'method': String(details.method || 'GET'), 'type': type,
			'tabId': tabId, 'ts': Date.now(), 'headers': headers, 'extra': extraNames
		};
		var cache = window.__wireRequestHeaders;
		var list = cache[host] || [];
		// 同 URL+同 method 的旧记录去掉，保留最新
		for(var j = list.length - 1; j >= 0; j--) {
			if(list[j].url === entry.url && list[j].method === entry.method) {
				list.splice(j, 1);
			}
		}
		list.push(entry);
		if(list.length > 8) {
			list.splice(0, list.length - 8);
		}
		cache[host] = list;
		var hosts = Object.keys(cache);
		if(hosts.length > 60) {
			var oldestHost = null, oldestTs = Infinity;
			for(var k = 0; k < hosts.length; k++) {
				var arr = cache[hosts[k]];
				var t = (arr && arr.length) ? arr[arr.length - 1].ts : 0;
				if(t < oldestTs) { oldestTs = t; oldestHost = hosts[k]; }
			}
			if(oldestHost && oldestHost !== host) {
				delete cache[oldestHost];
			}
		}
	} catch(e) {}
};
// 从缓存中选一条最合适的请求头：非标准头数量最多者优先（WAF/SW 注入头最全的请求，
// 例如 vcg 的 SW 资源请求会同时带 wt/sw-token/mwaap_*/m-y5xqvj1dn），其次 SW 发起、同路径、最新；
// 只在最近 90 秒内的记录里选，避免拿到过期 token；没有新记录时再退回全部。
window.__wirePickHeaders = function(host, targetUrl) {
	try {
		var cache = window.__wireRequestHeaders || {};
		var list = cache[String(host || '').toLowerCase()] || [];
		if(!list.length) {
			return null;
		}
		var target = String(targetUrl || '').split('?')[0];
		var now = Date.now();
		function pick(freshOnly) {
			var best = null, bestScore = -1;
			for(var i = list.length - 1; i >= 0; i--) {
				var e = list[i];
				if(!e || !e.headers || !e.headers.length) continue;
				if(freshOnly && (now - (e.ts || 0)) > 90000) continue;
				var score = 0;
				if(e.extra && e.extra.length > 0) score += e.extra.length * 10;
				if(e.tabId < 0) score += 5;
				try {
					if(target && e.url && e.url.split('?')[0] === target) score += 1;
				} catch(e2) {}
				if(score > bestScore) { bestScore = score; best = e; }
			}
			return best;
		}
		var best = pick(true);
		if(!best) {
			best = pick(false);
		}
		return best;
	} catch(e) { return null; }
};
// 合并：只补充“文档头里没有的【非标准头】”（wt/sw-token/mwaap_* 等）；标准浏览器头（UA/Accept/Referer/
// sec-fetch/Cookie 等）一律沿用主文档的，避免把某个 XHR 的 Accept 之类带进页面抓取、影响普通站
window.__wireMergeHeaders = function(headers, wire) {
	try {
		if(!wire || !wire.headers || !wire.headers.length) return;
		var have = {};
		for(var i = 0; i < headers.length; i++) {
			have[String(headers[i].name).toLowerCase()] = true;
		}
		var skip = { 'host':1, 'content-length':1, 'content-type':1, 'connection':1, 'transfer-encoding':1, 'upgrade':1, 'origin':1, 'if-none-match':1, 'if-modified-since':1 };
		for(var j = 0; j < wire.headers.length; j++) {
			var h = wire.headers[j];
			if(!h || !h.name) continue;
			var k = String(h.name).toLowerCase();
			if(skip[k] || have[k] || window.__wireHeaderStandardNames[k]) continue;
			have[k] = true;
			headers.push({ 'name': String(h.name), 'value': String(h.value === undefined ? '' : h.value) });
		}
	} catch(e) {}
};

window.requestIdToUUID = {};
chrome.webRequest.onBeforeSendHeaders.addListener(
	function(details) {
		if (details.url.includes('loadref')) {
			console.log("details",details);
	  }

		if(window.requestIdToUUID[details.requestId] !== undefined) {
			var uuid = window.requestIdToUUID[details.requestId];
			delete window.requestIdToUUID[details.requestId];
			var headers = [];
			for (var i = 0; i < details.requestHeaders.length; i++) {
				headers.push(details.requestHeaders[i].name+": "+details.requestHeaders[i].value)
			}
			sendMessageToTabs({id:details.tabId}, { 'actiontype': 3, 'info': {
				"id": "MDspider-UUID-"+uuid,
				"url": "window.ajaxRecordListRestultMap[\""+uuid+"\"] = [decodeURIComponent(\""+encodeURIComponent(headers.join(`\r\n`))+"\")];window.ajaxRecordListRestultMap[\""+uuid+"\"] = window.ajaxRecordListRestultMap[\""+uuid+"\"][0].split(\"\\\\r\\\\n\");",
				"type": 100
			}});
		} 

		// 顺手缓存网络层最终请求头（含站点 SW/WAF 注入的 wt/sw-token 等），供 getRequestHeaders 合并
		try { window.__wireCaptureHeaders(details); } catch(e) {}

		return {requestHeaders: details.requestHeaders};
	},
	{
		urls: ["<all_urls>"],
		types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'other']
	},
	["requestHeaders","extraHeaders"]
);


chrome.declarativeNetRequest.onRuleMatchedDebug.addListener(function(details) {
	var url = details.request.url;
	var reg = new RegExp('(?:.+?)(?:\\?|\\&)UUID\\=(\\w+)$');
	var match = url.match(reg);
	if(match && match[1]) {
		window.requestIdToUUID[details.request.requestId] = match[1];
	}
});
