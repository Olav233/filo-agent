import {spawn} from "node:child_process";
import {realpathSync} from "node:fs";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";

const profile=fileURLToPath(new URL("./compute_macos.sb",import.meta.url));
const python="/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/bin";
// Only fixture files and runtime libraries are readable. No network, no inherited environment.
export function operations(dir,row) {
  assert.equal(process.platform,"darwin");
  const cwd=realpathSync(dir);
  return {exec(command,path,{onData,signal,timeout}){
    assert.equal(realpathSync(path),cwd);
    signal?.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const proc=spawn("/usr/bin/sandbox-exec",["-D","WORK="+cwd,"-f",profile,
        "/bin/bash","--noprofile","--norc","-c",'ulimit -t 5 -f 0; '+command],{
        cwd,detached:true,stdio:["ignore","pipe","pipe"],
        env:{HOME:cwd,TMPDIR:cwd,PATH:python+":/bin:/usr/bin",PYTHONDONTWRITEBYTECODE:"1",LC_ALL:"en_US.UTF-8"}
      });
      const stop=()=>{if(proc.pid)try{process.kill(-proc.pid,"SIGKILL")}catch{}};
      const timer=setTimeout(stop,1000*Math.min(timeout||10,10));
      signal?.addEventListener("abort",stop,{once:true});
      let bytes=0;
      const receive=chunk=>{
        bytes+=chunk.length;
        if(bytes>30000)stop();
        else onData(chunk);
      };
      proc.stdout.on("data",receive);
      proc.stderr.on("data",receive);
      proc.once("error",reject);
      proc.once("close",exitCode=>{
        clearTimeout(timer);
        signal?.removeEventListener("abort",stop);
        stop();
        (row.isolatedBash??=[]).push({exitCode,bytes});
        resolve({exitCode});
      });
    });
  }};
}
