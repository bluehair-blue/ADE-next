import path from 'node:path';

// 검사용 작업 공간. root를 작업 공간으로, 그 아래 projects와 tools를 폴더 목록으로 본다.
// ADE는 폴더 배치를 정해 두지 않으므로 검사가 이 꼴을 직접 넘긴다.
export function fixtureProjects(root){
 return {workspaceRoot:root,roots:[{path:path.join(root,'projects'),category:'projects'},{path:path.join(root,'tools'),category:'tools'}]};
}
