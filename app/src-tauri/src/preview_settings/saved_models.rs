//! Reads model preferences as saved, also from the versions that assigned a model to each type of
//! work (1223e to 1223g). Their models become the list of worker models: a preset type turns into
//! a tag, the user's own into a note. A type without a model had no effect and is not kept.
//! Up to 1223i the default worker model was set apart from that list; it becomes its first entry.

use std::collections::BTreeMap;

use serde::Deserialize;

use super::{ModelPreferences, ProjectModels, RoleModel, SelectedModel, WORKER_TAGS, WorkerModel};

#[derive(Deserialize)]
struct WorkType {
    id: String,
    name: String,
    #[serde(default)]
    when: String,
}

type Assigned = BTreeMap<String, RoleModel>;

#[derive(Default, Deserialize)]
#[serde(default)]
struct Project {
    lead: Option<SelectedModel>,
    worker: Option<SelectedModel>,
    workers: Option<Vec<WorkerModel>>,
    work: Assigned,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Preferences {
    hub: Option<RoleModel>,
    lead: Option<RoleModel>,
    worker: Option<RoleModel>,
    fallback: Option<SelectedModel>,
    workers: Option<Vec<WorkerModel>>,
    projects: BTreeMap<String, Project>,
    #[serde(rename = "workTypes")]
    work_types: Option<Vec<WorkType>>,
    work: Assigned,
}

/// Before the types could be edited, settings held assignments to the presets only.
fn presets() -> Vec<WorkType> {
    WORKER_TAGS
        .iter()
        .map(|tag| WorkType {
            id: tag.id.clone(),
            name: tag.name.clone(),
            when: tag.when.clone(),
        })
        .collect()
}

/// `own` choices come before the general ones, type by type, as they did when saved.
fn convert(types: &[WorkType], own: &Assigned, general: &Assigned) -> Vec<WorkerModel> {
    let mut list: Vec<WorkerModel> = Vec::new();
    for kind in types {
        let Some(choice) = own.get(&kind.id).or_else(|| general.get(&kind.id)) else {
            continue;
        };
        let Some(model) = &choice.model else { continue };
        let at = list
            .iter()
            .position(|entry| entry.model == *model)
            .unwrap_or_else(|| {
                list.push(WorkerModel {
                    model: model.clone(),
                    thinking: choice.thinking,
                    tags: vec![],
                    note: String::new(),
                });
                list.len() - 1
            });
        let entry = &mut list[at];
        if WORKER_TAGS
            .iter()
            .any(|tag| tag.id == kind.id && tag.name == kind.name && tag.when == kind.when)
        {
            entry.tags.push(kind.id.clone());
            continue;
        }
        if !entry.note.is_empty() {
            entry.note.push('；');
        }
        entry.note.push_str(&kind.name);
        if !kind.when.is_empty() {
            entry.note.push('：');
            entry.note.push_str(&kind.when);
        }
    }
    list
}

impl From<Preferences> for ModelPreferences {
    fn from(saved: Preferences) -> Self {
        let types = saved.work_types.unwrap_or_else(presets);
        let general = saved.work;
        let projects = saved
            .projects
            .into_iter()
            .map(|(id, project)| {
                let workers = project.workers.or_else(|| {
                    (!project.work.is_empty()).then(|| convert(&types, &project.work, &general))
                });
                let models = ProjectModels {
                    lead: project.lead,
                    worker: project.worker,
                    workers,
                };
                (id, models)
            })
            .collect();
        let mut preferences = Self {
            hub: saved.hub,
            lead: saved.lead,
            worker: saved.worker,
            fallback: saved.fallback,
            workers: saved
                .workers
                .unwrap_or_else(|| convert(&types, &BTreeMap::new(), &general)),
            projects,
        };
        preferences.list_default_worker();
        preferences
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::ModelPreferences;

    fn read(saved: Value) -> Value {
        serde_json::to_value(serde_json::from_value::<ModelPreferences>(saved).unwrap()).unwrap()
    }

    #[test]
    fn assigned_types_become_worker_models() {
        let (a, b) = (
            json!({"provider":"p","id":"a"}),
            json!({"provider":"p","id":"b"}),
        );
        let types = json!([
            {"id":"frontend","name":"前端","when":"页面、组件、样式和交互"},
            {"id":"backend","name":"难的后端","when":"接口、数据和服务端逻辑"},
            {"id":"work-1","name":"论文写作","when":"改正文"},
            {"id":"testing","name":"测试","when":"编写和运行测试，检查功能"},
        ]);
        let prefs = read(json!({
            "lead":{"model":a,"thinking":"low"},
            "workTypes":types,
            "work":{"frontend":{"model":a,"thinking":"high"},"backend":{"model":b,"thinking":null},"work-1":{"model":a,"thinking":"low"}},
            "projects":{
                "own":{"lead":null,"worker":null,"work":{"frontend":{"model":b,"thinking":null}}},
                "plain":{"lead":a,"worker":null},
            },
        }));
        // The first type of a model sets its thinking level.
        assert_eq!(
            prefs["workers"],
            json!([
                {"model":a,"thinking":"high","tags":["frontend"],"note":"论文写作：改正文"},
                {"model":b,"thinking":null,"tags":[],"note":"难的后端：接口、数据和服务端逻辑"},
            ])
        );
        // A project chose type by type, so its list also holds what it took from the general one.
        assert_eq!(
            prefs["projects"]["own"]["workers"],
            json!([
                {"model":b,"thinking":null,"tags":["frontend"],"note":"难的后端：接口、数据和服务端逻辑"},
                {"model":a,"thinking":"low","tags":[],"note":"论文写作：改正文"},
            ])
        );
        assert!(prefs["projects"]["plain"]["workers"].is_null());
        assert_eq!(prefs["lead"]["thinking"], "low");
        assert_eq!(read(prefs.clone()), prefs);
    }

    #[test]
    fn the_default_worker_leads_the_list() {
        let (a, b) = (
            json!({"provider":"p","id":"a"}),
            json!({"provider":"p","id":"b"}),
        );
        let prefs = read(json!({"worker":{"model":a,"thinking":"low"}}));
        assert_eq!(
            prefs["workers"],
            json!([{"model":a,"thinking":"low","tags":[],"note":""}])
        );
        assert!(prefs["worker"].is_null());
        // One already on the list moves up with its tags and its own thinking level.
        let listed = json!([
            {"model":b,"thinking":null,"tags":["hard"],"note":""},
            {"model":a,"thinking":"high","tags":["routine"],"note":"n"},
        ]);
        let prefs = read(json!({"worker":{"model":a,"thinking":"low"},"workers":listed.clone()}));
        assert_eq!(prefs["workers"], json!([listed[1], listed[0]]));
        assert_eq!(read(prefs.clone()), prefs);
        // Without a model of its own, the role keeps its level and the list its order.
        let prefs = read(json!({"worker":{"model":null,"thinking":"low"},"workers":listed}));
        assert_eq!(prefs["worker"]["thinking"], "low");
        assert_eq!(prefs["workers"], listed);
    }

    #[test]
    fn other_saved_settings_still_open() {
        assert_eq!(read(json!({}))["workers"], json!([]));
        // Assignments from before the types were saved with them.
        let model = json!({"provider":"p","id":"a"});
        let prefs = read(json!({"work":{"testing":{"model":model,"thinking":null}}}));
        assert_eq!(prefs["workers"][0]["tags"], json!(["testing"]));
        // The new list wins over anything an older version left next to it.
        let prefs = read(json!({"workers":[],"work":{"testing":{"model":model,"thinking":null}}}));
        assert_eq!(prefs["workers"], json!([]));
    }
}
