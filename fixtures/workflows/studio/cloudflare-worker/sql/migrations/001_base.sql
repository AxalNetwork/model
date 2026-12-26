CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT NOT NULL);
CREATE TABLE user_sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), support_session INTEGER NOT NULL DEFAULT 0);
CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE project_members (project_id INTEGER NOT NULL REFERENCES projects(id), user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (project_id, user_id));
CREATE TABLE research_answers (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), owner_user_id INTEGER NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL);
CREATE TABLE notifications_inbox (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL);
