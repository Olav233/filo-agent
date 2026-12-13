import { expect, test } from "bun:test";
import { requestAlert, turnAlert, projectAlert } from "../notifications.js";

test("only decisions produce cards, without permission arguments or lock details", () => {
  expect(requestAlert({ draft:{ newProject:{name:"F"}, requirement:"build" } }, "")).toEqual({
    kind:"newProject", subject:"F", body:"build"
  });
  expect(requestAlert({ method:"tool/permission", params:{ kind:"file", input:"private" } }, "A")).toEqual({
    kind:"approval", subject:"A", body:"file"
  });
  expect(requestAlert({question:{text:"Why?"}}, "A")).toEqual({kind:"input", subject:"A", body:"Why?"});
  expect(requestAlert({method:"user/input", params:{question:"Where?"}}, "A")).toEqual({kind:"answer", subject:"A", body:"Where?"});
  expect(requestAlert({}, "A")).toBeNull();
  for (const waiting of ["command-limit","file-lock"]) {
    expect(requestAlert({method:"tool/permission", waiting, lock:{path:"private"}}, "Worker")).toBeNull();
  }
  expect(projectAlert({ status:"queued" })).toBeNull();
  for (const [status,kind] of [["done","reported"],["failed","projectFailed"],["stopped","stopped"]]) {
    expect(projectAlert({status,project:{name:"P"},title:"T",summary:"private"})).toEqual({kind,subject:"P",body:"T"});
  }
});

test("alerts do not expose remote errors, detached replies or duplicate reports", () => {
  const item = {kind:"assistant", text:" Result\nMore details"};
  const thread = {role:"chat", viewing:true, name:"Example", items:new Map([[1,item]])};
  expect(turnAlert(thread, "done")).toEqual({kind:"completed",subject:"Example",body:"Result"});
  expect(turnAlert({...thread,viewing:false}, "done").body).toBe("");
  expect(turnAlert(thread, "failed")).toEqual({kind:"failed",subject:"Example",body:""});
  for (const role of ["worker","lead","note"]) expect(turnAlert({...thread,role}, "done")).toBeNull();
  for (const status of ["interrupted","aborted"]) expect(turnAlert(thread, status)).toBeNull();
  const report = {kind:"user", input:[{type:"text",text:"项目回报 abc\nTask"}]};
  const hub = {...thread,role:"hub",items:new Map([[1,report],[2,item]])};
  expect(turnAlert(hub,"done")).toBeNull();
  hub.items.set(3,{kind:"user",input:[{type:"text",text:"next"}]});
  expect(turnAlert(hub,"done").body).toBe("");
  expect(turnAlert({...thread,role:"hub",viewing:false},"done")).toEqual({kind:"completed",subject:"Example",body:""});
  expect(turnAlert({...hub,items:new Map([[1,report],[2,item]]),viewing:false},"done")).toBeNull();
});

test("the core bounds titles and previews at Unicode character boundaries", () => {
  const label = "🍊".repeat(200);
  const notice = requestAlert({question:{text:label}}, label);
  expect(notice).toEqual({kind:"input",subject:"🍊".repeat(100),body:"🍊".repeat(180)});
});
