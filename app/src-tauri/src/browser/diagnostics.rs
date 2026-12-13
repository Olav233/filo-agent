use super::*;
use chromiumoxide::{
    Page,
    cdp::{
        browser_protocol::{network as net, page::EventFrameNavigated},
        js_protocol::runtime as rt,
    },
};
use serde_json::{Value, json};
use std::{collections::VecDeque, sync::Mutex as StdMutex};
#[derive(Default)]
pub(super) struct Log {
    messages: VecDeque<(String, String)>,
    failed: VecDeque<Value>,
}
fn push<T>(list: &mut VecDeque<T>, v: T) {
    if list.len() == 50 {
        list.pop_front();
    }
    list.push_back(v);
}
pub(super) struct Monitor {
    log: Arc<StdMutex<Log>>,
    task: tauri::async_runtime::JoinHandle<()>,
}
impl Drop for Monitor {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Monitor {
    pub fn read(&self, tool: &str, level: &str) -> Res<String> {
        let log = self.log.lock().map_err(err)?;
        if tool == "network" {
            return Ok(serde_json::to_string(&log.failed).map_err(err)?);
        }
        if !matches!(level, "all" | "error" | "warning") {
            return Err("level 无效".into());
        }
        Ok(log
            .messages
            .iter()
            .filter(|(k, _)| level == "all" || k == level)
            .map(|(k, v)| format!("{k}: {v}"))
            .collect::<Vec<_>>()
            .join("\n"))
    }
    pub async fn start(p: &Page) -> Res<Self> {
        let mut nav = p
            .event_listener::<EventFrameNavigated>()
            .await
            .map_err(err)?;
        let mut console = p
            .event_listener::<rt::EventConsoleApiCalled>()
            .await
            .map_err(err)?;
        let mut except = p
            .event_listener::<rt::EventExceptionThrown>()
            .await
            .map_err(err)?;
        let mut starts = p
            .event_listener::<net::EventRequestWillBeSent>()
            .await
            .map_err(err)?;
        let mut responses = p
            .event_listener::<net::EventResponseReceived>()
            .await
            .map_err(err)?;
        let mut errors = p
            .event_listener::<net::EventLoadingFailed>()
            .await
            .map_err(err)?;
        let mut done = p
            .event_listener::<net::EventLoadingFinished>()
            .await
            .map_err(err)?;
        let log = Arc::new(StdMutex::new(Log::default()));
        let dst = log.clone();
        let task = tauri::async_runtime::spawn(async move {
            let mut requests = HashMap::new();
            loop {
                tokio::select! {biased;
                    e=nav.next()=>{let Some(e)=e else{break};if e.frame.parent_id.is_none(){*dst.lock().unwrap()=Log::default();}}
                    e=starts.next()=>{let Some(e)=e else{break};requests.insert(e.request_id.clone(),(e.request.method.clone(),e.request.url.clone()));}
                    e=console.next()=>{let Some(e)=e else{break};let kind=serde_json::to_value(&e.r#type).unwrap_or_default();let msg=e.args.iter().map(|a|a.value.as_ref().map(|v|v.as_str().map(str::to_string).unwrap_or_else(||v.to_string())).or_else(||a.description.clone()).unwrap_or_default()).collect::<Vec<_>>().join(" ");push(&mut dst.lock().unwrap().messages,(kind.as_str().unwrap_or("log").into(),msg.chars().take(4000).collect()));}
                    e=except.next()=>{let Some(e)=e else{break};let d=&e.exception_details;push(&mut dst.lock().unwrap().messages,("error".into(),d.exception.as_ref().and_then(|x|x.description.clone()).unwrap_or_else(||d.text.clone())));}
                    e=responses.next()=>{let Some(e)=e else{break};if e.response.status>=400{let method=requests.get(&e.request_id).map(|(m,_)|m);push(&mut dst.lock().unwrap().failed,json!({"method":method,"url":e.response.url,"status":e.response.status}));}}
                    e=errors.next()=>{let Some(e)=e else{break};if let Some((method,url))=requests.remove(&e.request_id){push(&mut dst.lock().unwrap().failed,json!({"method":method,"url":url,"status":e.error_text}));}}
                    e=done.next()=>{let Some(e)=e else{break};requests.remove(&e.request_id);}
                }
            }
        });
        Ok(Self { log, task })
    }
}
