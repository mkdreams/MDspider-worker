function isSupportPartitionKey() {
	if(navigator && navigator.userAgentData && navigator.userAgentData.brands && parseInt(navigator.userAgentData.brands.find((v)=>{return v.brand === "Chromium";}).version) >= 119) {
		return true;
	}else{
		return false;
	}
}

function tabUpdate(tab, info, cb) {
	//{active: true ,autoDiscardable: false } info.param.tabProperties
	chrome.tabs.update(tab.id, info.param.tabProperties, function () {
		logTabApiError('tabUpdate.update', tab.id);
		textToBase64(true,function(base64){
			cb && cb(base64);
		});
	});
}

function getDomain(url) {
    try {
        const urlObj = new URL(url);
        return `${urlObj.protocol}//${urlObj.hostname}`;
    } catch (e) {
        console.error("Invalid URL:", e);
        return "";
    }
}

// get cookies
function getCookies(tab, info, cb) {
	if(tab === undefined) {
		var nowUrl = info.url;
		var option = {"url":nowUrl};
		if(isSupportPartitionKey()) {
			option["partitionKey"] = {};
		}else{
			console.warn("浏览器版本小于119，getCookies可能存在不完整");
		}
	
		chrome.cookies.getAll(option,function(cookies) {
			textToBase64(JSON.stringify(cookies),function(base64){
				cb(base64);
			});
		});
	}else{
		chrome.tabs.get(tab.id, function (nowTab) {
			logTabApiError('getCookies.get', tab.id);
			if(info.url === "") {
				var nowUrl = getDomain(tab.url);
			}else{
				var nowUrl = info.url;
			}
			var option = {"url":nowUrl};
			if(isSupportPartitionKey()) {
				option["partitionKey"] = {};
			}else{
				console.warn("浏览器版本小于119，getCookies可能存在不完整");
			}
		
			chrome.cookies.getAll(option,function(cookies) {
				textToBase64(JSON.stringify(cookies),function(base64){
					cb(base64);
				});
			});
		})
	}
}

// get cookies await
async function getCookiesSync(url) {
	return await new Promise(function(resolve,reject) {
		getCookies(undefined,{'url':url},(base64)=>{
			resolve(base64)
		});
	});
}

// 获取"浏览器真实请求头 + 协议/TLS 版本"：用于反爬站解封后让 curl 复用（含 Cookie / UA / sec-ch-ua 等）
// 返回 { url, status, requestHeaders:[{name,value}], protocol, tlsVersion, cipher, serverName }
function getRequestHeaders(tab, info, cb) {
	var tabId = (tab && tab.id !== undefined) ? tab.id : null;
	if(tabId === null) {
		// 没有 tab 时退回只取 cookie，避免调用方拿不到任何东西
		getCookies(undefined, info || {}, cb);
		return ;
	}
	var url = (info && info.url) ? info.url : '';
	var timeoutMs = (info && info.param && info.param.maxRunTime) ? parseInt(info.param.maxRunTime, 10) : 30000;

	var finished = false;
	var attachedByUs = false;
	var docRequest = null;
	var docResponse = null;
	var currentUrl = '';
	var timer = null;
	var docRequestId = '';
	var graceTimer = null;
	var challengeWait = false;

	function finish(result) {
		if(graceTimer) {
			clearTimeout(graceTimer);
			graceTimer = null;
		}
		if(attachedByUs) {
			attachedByUs = false;
			try {
				chrome.debugger.detach({ 'tabId': tabId }, function() {
					void chrome.runtime.lastError;
				});
			}catch(e) {}
		}
		textToBase64(JSON.stringify(result), function(base64) {
			cb(base64);
		});
	}

	function done(err) {
		if(finished) {
			return ;
		}
		finished = true;
		if(timer) {
			clearTimeout(timer);
			timer = null;
		}
		try { chrome.debugger.onEvent.removeListener(onEvent); }catch(e) {}

		if(err) {
			finish({ 'error': String(err), 'url': url });
			return ;
		}

		var headers = [];
		var rh = (docRequest && docRequest.headers) || {};
		for(var k in rh) {
			headers.push({ 'name': k, 'value': String(rh[k]) });
		}
		var sd = (docResponse && docResponse.securityDetails) || {};
		var sd = (docResponse && docResponse.securityDetails) || {};
		var baseResult = {
			'url': currentUrl || url,
			'status': docResponse ? (docResponse.status || 0) : 0,
			'requestHeaders': headers,
			'protocol': (docResponse && docResponse.protocol) ? docResponse.protocol : '',
			'tlsVersion': sd.protocol || '',
			'cipher': sd.cipher || '',
			'serverName': sd.serverName || ''
		};
		// 网络层头合并：站点 SW/WAF 注入的请求头（如 vcg 的 wt/sw-token）只在 webRequest.onBeforeSendHeaders
		// 里看得到（run_time_api.js 已按 host 缓存）；这里等最多 wireWaitMs 取最近一条合并进主文档头。
		// 不硬编码站名/头名：任何“文档头里没有、网络层请求上有”的头都会被补上。
		var wireWaitMs = 1800;
		if(info && info.param && info.param.wireWaitMs) {
			wireWaitMs = parseInt(info.param.wireWaitMs, 10) || wireWaitMs;
		}
		var wireStart = Date.now();
		var wireHost = '';
		try { wireHost = (new URL(currentUrl || url)).hostname.toLowerCase(); } catch(e) {}
		function finalizeWithWireHeaders() {
			if(!wireHost || typeof window.__wirePickHeaders !== 'function' || typeof window.__wireMergeHeaders !== 'function') {
				finish(baseResult);
				return ;
			}
			(function pollWire() {
				var wire = window.__wirePickHeaders(wireHost, currentUrl || url);
				if(wire) {
					window.__wireMergeHeaders(headers, wire);
					finish(baseResult);
					return ;
				}
				if(Date.now() - wireStart >= wireWaitMs) {
					finish(baseResult);
					return ;
				}
				setTimeout(pollWire, 120);
			})();
		}
		// CDP 的 requestWillBeSent.request.headers 不含 Cookie（Chrome 隐私限制）：单独用 Network.getCookies 取并合入
		cdp107Send(tabId, 'Network.getCookies', { 'urls': [url] }).then(function(res) {
			var list = (res && res.cookies) ? res.cookies : [];
			var jar = [];
			for(var i = 0; i < list.length; i++) {
				if(list[i] && list[i].name !== undefined) {
					jar.push(list[i].name + '=' + (list[i].value === undefined ? '' : list[i].value));
				}
			}
			if(jar.length > 0) {
				var cookieValue = jar.join('; ');
				var found = false;
				for(var j = 0; j < headers.length; j++) {
					if(String(headers[j].name).toLowerCase() === 'cookie') {
						headers[j].value = cookieValue;
						found = true;
					}
				}
				if(!found) {
					headers.push({ 'name': 'Cookie', 'value': cookieValue });
				}
			}
			finalizeWithWireHeaders();
		}).catch(function() {
			finalizeWithWireHeaders();
		});
	}

	function onDocLoaded() {
		if(finished || !docResponse) {
			return ;
		}
		var st = parseInt(docResponse.status || 0, 10);
		if(st >= 200 && st < 400) {
			done(null);
			return ;
		}
		// 首个文档是 403/5xx（JS 挑战页）时，等浏览器执行挑战后自动重载出的正式文档（最多等 4 秒）
		if(!challengeWait) {
			challengeWait = true;
			graceTimer = setTimeout(function() {
				if(!finished) {
					done(null);
				}
			}, 4000);
		}
	}

	function onEvent(source, method, params) {
		if(finished || !source || source.tabId !== tabId) {
			return ;
		}
		if(method === 'Network.requestWillBeSent') {
			if((params.type === 'Document' || params.type === 'document')) {
				docRequest = params.request || null;
				docResponse = null;
				docRequestId = params.requestId || '';
				if(params.documentURL) {
					currentUrl = params.documentURL;
				}
			}
		}else if(method === 'Network.responseReceived') {
			if((params.type === 'Document' || params.type === 'document') && (!docRequestId || params.requestId === docRequestId)) {
				docResponse = params.response || null;
			}
		}else if(method === 'Network.loadingFinished') {
			if(params.requestId === docRequestId) {
				onDocLoaded();
			}
		}
	}

	timer = setTimeout(function() {
		// 超时：主文档请求已捕获就返回（拿不到响应头/TLS），否则报错
		done(docRequest ? null : 'timeout');
	}, timeoutMs);

	cdp107Attach(tabId).then(function(byUs) {
		attachedByUs = byUs;
		chrome.debugger.onEvent.addListener(onEvent);
		return cdp107Send(tabId, 'Network.enable', {
			'maxTotalBufferSize': 64 * 1024 * 1024,
			'maxResourceBufferSize': 16 * 1024 * 1024,
			'maxPostDataSize': 8 * 1024 * 1024
		});
	}).then(function() {
		if(finished) {
			return ;
		}
		// Page.navigate 保证一定发起一次导航（同 URL 重新赋值 location.href 可能被浏览器吞掉）
		return cdp107Send(tabId, 'Page.navigate', { 'url': url }).catch(function(e) {
			if(/context was destroyed|Cannot find context|navigated or closed/i.test(e && e.message || '')) {
				return ;
			}
			throw e;
		});
	}).catch(function(e) {
		done(e && e.message ? e.message : String(e));
	});
}

//delete cookies
function clearCookies(tab, info, cb) {
	var c = 0;
	var option = {"url":info.url};
	if(isSupportPartitionKey()) {
		option["partitionKey"] = {};
	}else{
		console.warn("浏览器版本小于119，clearCookies可能存在不完整");
	}

	console.log("option",option);

	chrome.cookies.getAll(option,function(cookies) {
		cookies.forEach(function(cookie) {
			if(isSupportPartitionKey()) {
				chrome.cookies.remove({
					'url':info.url,
					'name':cookie.name,
					'storeId':cookie.storeId,
					'partitionKey':{}
				});
			}else{
				chrome.cookies.remove({
					'url':info.url,
					'name':cookie.name,
					'storeId':cookie.storeId
				});
			}
			c++;
		});

		console.log("clearCookies "+info.url+" => "+c);
		cb(c);
	});
}

async function clearCookiesSync(tab, info) {
	return await new Promise(function(resolve,reject) {
		clearCookies(tab, info ,(c)=>{
			resolve(c)
		});
	});
}

// set cookies
function setCookies(tab, info, cb) {
	var c = -1;
	if (!info.param.cookies){
		textToBase64(c,function(base64){
			cb(base64);
		});
	}

	c++;

	let cookies = JSON.parse(info.param.cookies)
	cookies.forEach(function(cookie) {
		c++;
		chrome.cookies.set(fullCookie(info.url,cookie));
	})

	textToBase64(c,function(base64){
		cb(base64);
	});
}

// set cookies
function waiteComplete(tab, info, cb) {
	var delay = 3000;
	if(info && info.param && info.param.delay) {
		delay = info.param.delay;
	}

	var maxTimes = 20;
	if(info && info.param && info.param.maxTimes) {
		maxTimes = info.param.maxTimes;
	}

	(async ()=>{
		while(true) {
			var canBreak = false;
			if(info && info.param && info.param.preAction) {
				var doneCheckAction = info.param.preAction;
				delete doneCheckAction["results"];
				if(!doneCheckAction.param) {
					doneCheckAction.param = {};
				}
				doneCheckAction.param["skipRecaptcha"] = true;

				if(doneCheckAction.param && doneCheckAction.param.sub) {
					doneCheckAction.param.sub.forEach((subAction)=>{
						if(!subAction.param) {
							subAction.param = {};
						}
						delete subAction["results"];
						subAction.param["skipRecaptcha"] = true;
					});
				}
			}else{
				var doneCheckAction = {
					"url":"return '<'+window.location.href+'>'+document.getElementsByTagName('html')[0].innerHTML;",
					"type":100,
					"param": {
						"delay":delay,
						"background":true,
						"skipRecaptcha":true,
					}
				};
			}

			var data = await new Promise(function(doneCheckActionPromiseResolve,reject) {
				doneCheckAction['doneCheckActionPromiseResolve'] = doneCheckActionPromiseResolve;
				sendAction(tab, doneCheckAction, function(){
					runActionComplete(tab, doneCheckAction, function(tab, infoTemp) {
						runSub(tab, infoTemp, function(tab, infoTemp) {
							getHml(tab, infoTemp);
						},0)
					});
				});
			});

			var response = data[1];
			if(info && info.param && info.param.match && !await myEval(info.param.match,{data,response})) {
				canBreak = true;
				console.log("canBreak",canBreak);
			}

			console.log("maxTimes",maxTimes,canBreak);
			if(--maxTimes <= 0 || canBreak) {
				if(maxTimes <= 0 && info && info.param && info.param.timeOutCb) {
					await myEval(info.param.timeOutCb,{data,response});
				}
				textToBase64('1',function(base64){
					cb(base64);
				});
				break;
			}
		}
	})();
}

function fullCookie(url,fullCookie) {
	var newCookie = {};
	newCookie.url = url;

	if (!fullCookie.hostOnly) {
		newCookie.domain = fullCookie.domain;
	}

	newCookie.httpOnly = fullCookie.httpOnly;

	newCookie.name = fullCookie.name;
	newCookie.path = fullCookie.path;

	if (fullCookie.sameSite !== undefined) {
		newCookie.sameSite = fullCookie.sameSite;
	}

	if (fullCookie.partitionKey !== undefined && isSupportPartitionKey()) {
		newCookie.partitionKey = fullCookie.partitionKey;
	}

	newCookie.secure = fullCookie.secure;

	if (!fullCookie.session) {
		newCookie.expirationDate = fullCookie.expirationDate;
	}

	newCookie.storeId = fullCookie.storeId;
	newCookie.value = fullCookie.value;

	return newCookie;
}

function screenshot(tab, info, cb,screenshotCount) {
	if(screenshotCount === undefined) {
		screenshotCount = 0;
	}

	var width = 1920;
	if(info && info.param && info.param.width) {
		width = info.param.width;
	}
	var height = 1920;
	if(info && info.param && info.param.height) {
		height = info.param.height;
	}

	var init = 0;
	if(info && info.param && info.param.init) {
		init = info.param.init;
	}

	screenshotCount++;
	new Promise(function(resolve,reject) {
		chrome.windows.update(tab.windowId, { focused: true, width: width, height: height }, function () {
			resolve(true);
		});
	}).then(function() {
		return new Promise(function(resolve,reject) {
			chrome.tabs.update(tab.id, { active: true }, function () {
				logTabApiError('screenshot.tabsUpdate', tab.id);
				if(init === 1) {
					//已附加（例如被响应体改写的模块占用）时也继续，避免后续 sendCommand 之前的流程卡住
					chrome.debugger.attach({ tabId: tab.id }, '1.3').then(function(){
						resolve(true);
					},function(){
						resolve(true);
					});
				}else{
					resolve(true);
				}
			});
		});
	}).then(function(){
		if(init === 1) {
			cb();
			return;
		}

		if(init === 2) {
			chrome.debugger.detach({ tabId: tab.id });

			cb();
			return;
		}

		if (chrome.runtime.lastError) {
			console.error(chrome.runtime.lastError);
		}

		chrome.debugger.sendCommand(
			{"tabId":tab.id},
			"Page.captureScreenshot",
			{"format": "png"},
		).then((data)=>{
			//retry 3 times
			if(!data.data && screenshotCount <= 3) {
				setTimeout(()=>{
					screenshot(tab, info, cb,screenshotCount);
				},500);
			}else{
				cb('data:image/png;base64,'+data.data);
			}
		}).catch((err) => {
				console.log(err);
				cb(err.toString());
		});

		chrome.debugger.sendCommand(
			{"tabId":tab.id},
			"Page.captureScreenshot",
			{"format": "png"},
		).then(data=>{
			//retry 3 times
			if(!data.data && screenshotCount <= 3) {
				setTimeout(()=>{
					screenshot(tab, info, cb,screenshotCount);
				},500);
			}else{
				cb('data:image/png;base64,'+data.data);
			}
		});
	});
}

function updateConfig(tab, info, cb) {
	configs = JSON.parse(convertBackticksToEscapedQuotes(info.url));
	for(var configName in configs) {
		window[configName] = configs[configName];
	}

	textToBase64("true",function(base64){
		cb(base64);
	});
}

function pingUser(tab, info, cb) {
	chrome.windows.getCurrent(function(win) {
		wsPost({
			id:4,
			method:"Robot.PingBrowserUser",
			params:[window.workCreateFlag,window.userDataPath,win.width,win.height,win.left,win.top]
		},undefined,'json').then(function(data) {
			if(cb) {
				textToBase64(JSON.stringify(data),function(base64){
					cb(base64);
				});
			}
		},'json');
	})
}

function ReplaceNowUser(tab, info, cb) {
	wsPost({
		id:4,
		method:"Robot.ReplaceNowUser",
		params:[window.workCreateFlag,window.userDataPath,window.spiderSlaveApiCb+'?isDelete=1&sFlag='+window.spiderSlaveFlag+'&workCreateFlag='+window.workCreateFlag+'&info='+encodeURIComponent(JSON.stringify(info))]
	},undefined,'json').then(function(data) {
		if(cb) {
			textToBase64(JSON.stringify(data),function(base64){
				cb(base64);
			});
		}
	},'json');
}

function PauseNowUser(tab, info, cb) {
	wsPost({
		id:4,
		method:"Robot.PauseNowUser",
		params:[window.workCreateFlag,window.userDataPath,window.spiderSlaveApiCb+'?isDelete=1&sFlag='+window.spiderSlaveFlag+'&workCreateFlag='+window.workCreateFlag+'&info='+encodeURIComponent(JSON.stringify(info)),info['pauseMs']]
	},undefined,'json').then(function(data) {
		if(cb) {
			textToBase64(JSON.stringify(data),function(base64){
				cb(base64);
			});
		}
	},'json');
}

function moveKeepLiveUser(tab, info, cb) {
	wsPost({
		id:4,
		method:"Robot.MoveKeepLiveBrowserUser",
		params:[window.workCreateFlag,window.userDataPath,window.spiderSlaveApiCb+'?isDelete=1&sFlag='+window.spiderSlaveFlag+'&workCreateFlag='+window.workCreateFlag+'&info='+encodeURIComponent(JSON.stringify(info))]
	},undefined,'json').then(function(data) {
		if(cb) {
			textToBase64(JSON.stringify(data),function(base64){
				cb(base64);
			});
		}
	},'json');
}

function createUser(tab, info, cb) {
	wsPost({
		id:4,
		method:"Robot.CreatBrowserUser",
		params:[randomStr()]
	},undefined,'json').then(function(data) {
		if(info.param && info.param.saveas) {
			info[info.param.saveas] = data;
		}
		
		if(cb) {
			textToBase64(JSON.stringify(data),function(base64){
				cb(base64);
			});
		}
	},'json');
}

function deleteUser(tab, info, cb) {
	wsPost({
		id:4,
		method:"Robot.DeleteBrowserUser",
		params:[info.url]
	},undefined,'json').then(function(data) {
		if(cb) {
			textToBase64(JSON.stringify(data),function(base64){
				cb(base64);
			});
		}
	});
}

function closeAllWind(tab, info) {
	wsPost({
		id:4,
		method:"Robot.CloseBrowserUser",
		params:[info.url]
	},undefined,'json').then(function(data) {
		if(cb) {
			textToBase64('true',function(base64){
				cb(base64);
			});
		}
	});
}
