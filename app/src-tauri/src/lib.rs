//! LumeLog Tauri v2 entry point. The whole point of this crate is to be THIN:
//! every command forwards to `lumelog-core` (spec §3 — heavy logic lives in the
//! pure-Rust crate, reused by the CLI in Task 7 and this shell). Streams that
//! the front end consumes are delivered over `tauri::ipc::Channel`s.

mod ai;
mod can_export;
mod can_preview;
mod can_timing;
mod commands;
mod compare;
mod config;
mod dbc_browser;
mod dto;
mod export_file;
mod fif;
mod gitinfo;
mod input;
mod issues;
mod keymap;
mod launch;
mod logfind;
// Native macOS application menu (items forward `menu:` ids to the front end).
mod menu;
mod mf4;
mod monitor;
mod monitor_alert;
pub mod ocr;
mod parser_export;
mod plugins;
mod query;
mod recent;
mod recovery;
mod script;
mod selection;
mod staged;
mod state;
mod table;
mod viewers;
mod wasmi_host;
mod watch;
mod workspace;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(launch::collect())
        .menu(menu::build)
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            let id = event.id().0.as_str();
            if id.starts_with("menu:") {
                let _ = app.emit("menu://action", id);
            }
        })
        .setup(|app| {
            // windows: unused otherwise.
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            // AppKit appends English AutoFill / Dictation / Emoji items to the
            // Edit menu once the menu is installed; strip them after the run
            // loop is up (needs the main thread, so hop back from a timer).
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(600));
                    let _ = handle.run_on_main_thread(menu::strip_system_edit_items);
                });
            }
            Ok(())
        })
        // Single-instance MUST be the first plugin (its callback fires before
        // any window exists): forward the second launch's file args and focus.
        .plugin(tauri_plugin_single_instance::init(launch::forward))
        .plugin(tauri_plugin_dialog::init())
        .manage(state::AppDocs::default())
        .manage(selection::report::Replies::default())
        .manage(workspace::Workspaces::default())
        .manage(logfind::Sessions::default())
        .manage(compare::Sessions::default())
        .manage(can_timing::Sessions::default())
        .manage(table::Sessions::default())
        .manage(parser_export::Session::default())
        .manage(plugins::builtin::export::Session::default())
        .manage(mf4::Mf4Sessions::default())
        .manage(watch::AppWatch::default())
        .manage(std::sync::Arc::new(std::sync::Mutex::new(
            viewers::ViewerSessions::default(),
        )))
        .invoke_handler(tauri::generate_handler![
            commands::app_ping,
            workspace::workspace_begin,
            commands::ocr_image,
            commands::doc_new,
            commands::reveal_in_folder,
            commands::doc_open,
            commands::doc_chunk,
            commands::doc_reload,
            commands::doc_reload_finish,
            commands::doc_tail_append,
            monitor::doc_monitor_probe,
            monitor_alert::monitor_alert_validate,
            monitor_alert::monitor_alert_scan,
            commands::doc_set_encoding,
            commands::doc_close,
            commands::watch_subscribe,
            commands::watch_status,
            commands::keymap_get,
            commands::keymap_set,
            commands::keymap_reset,
            ai::ai_config_get,
            ai::ai_config_set,
            ai::ai_chat_stream,
            ai::ai_chat_cancel,
            ai::ai_models_list,
            ai::ai_save_text,
            commands::mf4_open,
            commands::mf4_close,
            commands::mf4_channels,
            commands::mf4_records,
            commands::mf4_series,
            commands::mf4_summary,
            commands::mf4_export_csv,
            commands::mf4_export_cancel,
            commands::script_list,
            commands::script_read,
            commands::script_write,
            commands::script_delete,
            commands::script_run,
            script::preview::script_preview,
            commands::script_cancel,
            plugins::syntax_plugins_list,
            plugins::parser_plugins_list,
            plugins::builtin::preview::parser_regex_preview,
            plugins::builtin::export::field_export_prepare,
            plugins::builtin::export::field_export_finish,
            commands::parser_run,
            commands::parser_cancel,
            parser_export::parser_export_begin,
            parser_export::parser_export_rows,
            parser_export::parser_export_finish,
            parser_export::parser_export_abort,
            commands::viewer_open,
            commands::viewer_rows,
            commands::viewer_close,
            commands::viewer_export_csv,
            commands::viewer_pdf_bytes,
            recent::recent_list,
            recent::recent_catalog,
            recent::recent_remove,
            recent::recent_pin,
            recent::recent_clear,
            commands::doc_save,
            commands::doc_list,
            commands::search_run,
            commands::search_cancel,
            logfind::log_find,
            logfind::log_find_page,
            logfind::log_find_close,
            commands::dbc_import,
            dbc_browser::checks::dbc_checks,
            dbc_browser::checks::dbc_check_text,
            dbc_browser::dbc_signals,
            dbc_browser::trial::dbc_trial,
            dbc_browser::trial::dbc_trial_chunk,
            dbc_browser::trial::edit::dbc_preview_edit,
            dbc_browser::dbc_values,
            dbc_browser::dbc_release,
            commands::can_parse,
            commands::can_parse_blf,
            can_timing::can_timing_open,
            can_timing::can_timing_page,
            can_timing::can_timing_export,
            can_timing::can_timing_finish,
            can_timing::can_timing_close,
            commands::can_cancel,
            commands::can_decode_snippet,
            can_preview::can_regex_preview,
            query::filter_run,
            issues::issue_run,
            issues::sample::issue_sample,
            issues::issue_export,
            commands::filter_cancel,
            commands::doc_lines_at,
            selection::doc_line_page,
            selection::doc_line_locate,
            selection::doc_selection_text,
            selection::doc_selection_export,
            selection::report::selection_report,
            selection::report::selection_report_reply,
            selection::report::generated::export_text_stream,
            export_file::export_text,
            query::export_lines,
            commands::export_cancel,
            commands::export_csv,
            commands::export_jsonl,
            commands::can_export_blf_csv,
            commands::can_export_blf_jsonl,
            commands::export_can_cancel,
            commands::recovery_save,
            commands::recovery_list,
            commands::recovery_load,
            commands::recovery_discard,
            commands::recovery_enabled,
            commands::recovery_set_enabled,
            commands::git_probe,
            commands::git_status,
            commands::git_log,
            commands::git_commit_files,
            commands::git_diff_file,
            commands::git_init,
            commands::git_commit,
            commands::git_commit_all,
            commands::git_stage_path,
            commands::git_unstage_path,
            commands::git_discard_plan,
            commands::git_discard_path,
            commands::git_branches,
            commands::git_branch_create,
            commands::git_checkout_branch,
            commands::git_checkout_commit,
            commands::git_revert_commit,
            commands::git_remote_status,
            commands::git_remotes,
            commands::git_remote_add,
            commands::git_remote_set_url,
            commands::git_remote_remove,
            commands::git_fetch,
            commands::git_pull,
            commands::git_push,
            commands::git_merge_state,
            commands::git_merge_commit,
            commands::git_merge_abort_plan,
            commands::git_merge_abort,
            commands::git_conflicts,
            commands::git_worktree_file,
            commands::git_conflict_plan,
            commands::git_resolve_conflict,
            fif::fif_run,
            compare::compare_open,
            compare::compare_rows,
            compare::compare_blocks,
            compare::compare_verify,
            compare::compare_output,
            compare::compare_close,
            table::table_open,
            table::table_rows,
            table::table_output,
            table::table_close,
            launch::launch_args,
            launch::launch_handled,
        ])
        .run(tauri::generate_context!())
        .expect("error while running LogLume");
}
