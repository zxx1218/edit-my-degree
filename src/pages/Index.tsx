import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import EducationHeader from "@/components/EducationHeader";
import SectionHeader from "@/components/SectionHeader";
import EducationCard from "@/components/EducationCard";
import EmptyStateCard from "@/components/EmptyStateCard";
import EditEducationDialog from "@/components/EditEducationDialog";
import ActionMenuDialog from "@/components/ActionMenuDialog";
import AddRecordDialog from "@/components/AddRecordDialog";
import AddExamDialog from "@/components/AddExamDialog";
import { toast } from "sonner";
import { getUserData, updateData, sendHeartbeat } from "@/lib/api";
import { 
  sortByDegreeLevel, 
  sortByDegreeType, 
  insertRecordAtCorrectPosition, 
  insertDegreeRecordAtCorrectPosition,
  extractDegreeType,
  DegreeLevel,
  DegreeType 
} from "@/lib/educationSort";
import { getDailyBanner, getTotalBannerImages } from "@/lib/utils";
import { useAuth } from "@/contexts/AuthContext";

interface EducationRecord {
  id: string;
  school: string;
  major: string;
  studyType: string;
  degreeLevel: string;
  degreeType?: string;
  type: "student-status" | "education" | "degree" | "exam";
  created_at?: string;
}

const Index = () => {
  const navigate = useNavigate();
  const { currentUser } = useAuth();
  const [selectedRecord, setSelectedRecord] = useState<EducationRecord | null>(null);
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isActionMenuOpen, setIsActionMenuOpen] = useState(false);
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [isExamAddDialogOpen, setIsExamAddDialogOpen] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string>("");
  const [bannerImage, setBannerImage] = useState<string>("/certification-banner.png");

  const [studentStatus, setStudentStatus] = useState<EducationRecord[]>([]);
  const [educationRecords, setEducationRecords] = useState<EducationRecord[]>([]);
  const [degreeRecords, setDegreeRecords] = useState<EducationRecord[]>([]);
  const [examRecords, setExamRecords] = useState<any[]>([]);
  const [isDeleting, setIsDeleting] = useState(false);

  const convertToEducationRecord = useCallback((item: any, type: string): EducationRecord => ({
    id: item.id,
    school: item.school,
    major: type === "exam" ? item.year : item.major,
    studyType: item.study_type || "",
    degreeLevel: item.degree_level || "",
    degreeType: item.degree_type || "",
    type: type as any,
    created_at: item.created_at,
  }), []);

  // 初始化banner图片
  useEffect(() => {
    const totalImages = getTotalBannerImages();
    const dailyBanner = getDailyBanner(totalImages);
    setBannerImage(dailyBanner);
  }, []);

  // 在线状态心跳：进入页面立即上报，之后每分钟一次；标签页恢复可见时补报
  useEffect(() => {
    const username = currentUser?.username;
    if (!username) return;

    const beat = () => {
      sendHeartbeat(username).catch(() => {
        // 心跳失败不影响主流程
      });
    };

    beat();
    const timer = setInterval(beat, 60000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") beat();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [currentUser?.username]);

  const { data: userData, isLoading: loading } = useQuery({
    queryKey: ["userData", currentUser?.id],
    queryFn: async () => {
      if (!currentUser) {
        navigate("/login");
        return null;
      }

      setCurrentUserId(currentUser.id);
      const data = await getUserData(currentUser.id);

      return data;
    },
    enabled: !!currentUser,
    staleTime: 5000,
  });

  useEffect(() => {
    if (!userData) return;
    setStudentStatus(sortByDegreeLevel(userData.studentStatus.map((item: any) => convertToEducationRecord(item, "student-status"))));
    setEducationRecords(sortByDegreeLevel(userData.education.map((item: any) => convertToEducationRecord(item, "education"))));
    setDegreeRecords(sortByDegreeType(userData.degree.map((item: any) => convertToEducationRecord(item, "degree"))));
    setExamRecords(userData.exam.map((item: any) => ({ ...item, type: "exam" })));
  }, [userData, convertToEducationRecord]);

  const handleLongPress = (record: EducationRecord) => {
    setSelectedRecord(record);
    setIsActionMenuOpen(true);
  };

  const handleEmptyCardLongPress = (type: "student-status" | "education" | "degree" | "exam") => {
    const tempRecord: EducationRecord = {
      id: 'temp',
      school: '',
      major: '',
      studyType: '',
      degreeLevel: '',
      type: type
    };
    setSelectedRecord(tempRecord);
    
    if (type === "exam") {
      setIsExamAddDialogOpen(true);
    } else {
      setIsAddDialogOpen(true);
    }
  };

  const handleEdit = () => {
    setIsEditDialogOpen(true);
  };

  const handleAdd = () => {
    if (!selectedRecord) return;
    
    // 考研信息不需要选择学历层次，直接打开添加弹窗
    if (selectedRecord.type === "exam") {
      setIsExamAddDialogOpen(true);
    } else {
      setIsAddDialogOpen(true);
    }
  };

  const handleAddWithLevel = async (data: { level: DegreeLevel | DegreeType; school: string; major: string; studyType?: string }) => {
    if (!selectedRecord) return;

    try {
      const tableMap: Record<string, string> = {
        "student-status": "student_status",
        "education": "education",
        "degree": "degree",
        "exam": "exam",
      };

      const table = tableMap[selectedRecord.type];
      
      // 根据类型构建不同的数据
      let newData;
      
      if (selectedRecord.type === "degree") {
        newData = {
          name: "浆果儿",
          gender: "男",
          school: data.school,
          degree_type: data.level, // 学位使用 degree_type
          degree_level: "", // 学位的 degree_level 可以为空
          major: data.major,
        };
      } else if (selectedRecord.type === "exam") {
        // 考研信息不需要 degree_level 字段，使用当前年份作为默认值
        const currentYear = new Date().getFullYear();
        newData = {
          name: "浆果儿",
          school: data.school,
          year: currentYear.toString(),
          note: "系统提供2006年以来入学的硕士研究生报名和成绩数据。",
        };
      } else {
        // 学历/学籍使用 degree_level
        newData = {
          name: "浆果儿",
          gender: "男",
          school: data.school,
          major: data.major,
          study_type: data.studyType || "全日制",
          degree_level: data.level,
        };
      }

      const result = await updateData(table, "insert", currentUserId, newData);
      
      if (result.success && result.data) {
        // 如果是添加研究生学籍（硕士或博士），需要重新加载完整数据
        // 因为后端可能会自动创建学历、学位和考研信息
        const isGraduateStudent = data.level === '硕士研究生' || data.level === '博士研究生';
        
        if (isGraduateStudent && selectedRecord.type === "student-status") {
          // 等待1.5秒，给后端足够时间完成衍生数据创建
          await new Promise(resolve => setTimeout(resolve, 1500));
          
          // 重新加载完整的用户数据
          const userData = await getUserData(currentUserId);
          
          // 转换并排序数据
          setStudentStatus(sortByDegreeLevel(userData.studentStatus.map((item: any) => convertToEducationRecord(item, "student-status"))));
          setEducationRecords(sortByDegreeLevel(userData.education.map((item: any) => convertToEducationRecord(item, "education"))));
          setDegreeRecords(sortByDegreeType(userData.degree.map((item: any) => convertToEducationRecord(item, "degree"))));
          setExamRecords(userData.exam.map((item: any) => ({ ...item, type: "exam" })));
          
          toast.success("已添加新记录，并自动生成了相关学历、学位和考研信息", { duration: 2000 });
        } else {
          // 非研究生学籍，使用原有的局部更新逻辑
          const newRecord: EducationRecord = {
            id: result.data[0].id,
            school: result.data[0].school,
            major: selectedRecord.type === "exam" ? "" : (result.data[0].major || ""),
            studyType: result.data[0].study_type || "",
            degreeLevel: result.data[0].degree_level || "",
            degreeType: result.data[0].degree_type || "",
            type: selectedRecord.type,
            created_at: result.data[0].created_at,
          };

          // 使用排序函数重新排序列表
          switch (selectedRecord.type) {
            case "student-status":
              setStudentStatus(sortByDegreeLevel([...studentStatus, newRecord]));
              break;
            case "education":
              setEducationRecords(sortByDegreeLevel([...educationRecords, newRecord]));
              break;
            case "degree":
              setDegreeRecords(sortByDegreeType([...degreeRecords, newRecord]));
              break;
            case "exam":
              setExamRecords([...examRecords, { ...result.data[0], type: "exam" }]);
              break;
          }

          toast.success("已添加新记录", { duration: 1500 });
        }
      }
    } catch (error) {
      toast.error("添加记录失败", { duration: 1500 });
    }
  };

  const handleDelete = async () => {
    if (!selectedRecord || isDeleting) return;

    setIsDeleting(true);
    try {
      const tableMap: Record<string, string> = {
        "student-status": "student_status",
        "education": "education",
        "degree": "degree",
        "exam": "exam",
      };

      const table = tableMap[selectedRecord.type];
      console.log('[删除] 开始删除记录:', { table, id: selectedRecord.id, userId: currentUserId });
      
      await updateData(table, "delete", currentUserId, undefined, selectedRecord.id);

      const deleteFromList = (list: EducationRecord[]) =>
        list.filter((r) => r.id !== selectedRecord.id);

      switch (selectedRecord.type) {
        case "student-status":
          setStudentStatus(deleteFromList(studentStatus));
          break;
        case "education":
          setEducationRecords(deleteFromList(educationRecords));
          break;
        case "degree":
          setDegreeRecords(deleteFromList(degreeRecords));
          break;
        case "exam":
          setExamRecords(deleteFromList(examRecords));
          break;
      }

      console.log('[删除] 记录删除成功:', { table, id: selectedRecord.id });
      toast.success("已删除记录", { duration: 1500 });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '未知错误';
      console.error('[删除] 记录删除失败:', { 
        message: errorMsg, 
        recordId: selectedRecord?.id,
        recordType: selectedRecord?.type,
        originalError: error 
      });
      toast.error(`删除记录失败: ${errorMsg}`, { duration: 2000 });
    } finally {
      setIsDeleting(false);
    }
  };

  const handleCardClick = async (record: EducationRecord) => {
    setLoadingDetail(true);
    
    try {
      // 先加载详细数据
      const data = await getUserData(currentUserId);
      
      // 根据类型找到对应的详细记录
      let detailRecord = null;
      if (record.type === "student-status") {
        detailRecord = data.studentStatus.find((r: any) => r.id === record.id);
      } else if (record.type === "education") {
        detailRecord = data.education.find((r: any) => r.id === record.id);
      } else if (record.type === "degree") {
        detailRecord = data.degree.find((r: any) => r.id === record.id);
      } else if (record.type === "exam") {
        detailRecord = data.exam.find((r: any) => r.id === record.id);
      }
      
      // 数据加载完成后再跳转
      if (record.type === "student-status") {
        navigate(`/student-status/${record.id}`, { state: { record, detailRecord } });
      } else if (record.type === "education") {
        navigate(`/education/${record.id}`, { state: { record, detailRecord } });
      } else if (record.type === "degree") {
        navigate(`/degree/${record.id}`, { state: { record, detailRecord } });
      } else if (record.type === "exam") {
        navigate(`/exam/${record.id}`, { state: { record, detailRecord } });
      }
    } catch (error) {
      toast.error("加载详情失败", { duration: 1500 });
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleSave = async (updatedRecord: EducationRecord) => {
    try {
      const tableMap: Record<string, string> = {
        "student-status": "student_status",
        "education": "education",
        "degree": "degree",
        "exam": "exam",
      };

      const table = tableMap[updatedRecord.type];
      
      // 构建数据库更新数据，将前端字段名映射到数据库字段名
      const updatePayload: any = {
        school: updatedRecord.school,
      };

      // 根据类型添加不同的字段
      if (updatedRecord.type === "degree") {
        updatePayload.degree_type = updatedRecord.degreeType;
        updatePayload.major = updatedRecord.major;
        // 确保前端记录也更新了degreeType字段
        updatedRecord.degreeType = updatedRecord.degreeType;
      } else if (updatedRecord.type === "exam") {
        // 考研信息将major字段映射到year字段
        updatePayload.year = updatedRecord.major;
      } else {
        updatePayload.major = updatedRecord.major;
        updatePayload.study_type = updatedRecord.studyType;
        updatePayload.degree_level = updatedRecord.degreeLevel;
      }

      await updateData(table, "update", currentUserId, updatePayload, updatedRecord.id);

      const updateList = (list: EducationRecord[]) =>
        list.map((r) => (r.id === updatedRecord.id ? updatedRecord : r));

      switch (updatedRecord.type) {
        case "student-status":
          setStudentStatus(sortByDegreeLevel(updateList(studentStatus)));
          break;
        case "education":
          setEducationRecords(sortByDegreeLevel(updateList(educationRecords)));
          break;
        case "degree":
          setDegreeRecords(sortByDegreeType(updateList(degreeRecords)));
          break;
        case "exam":
          setExamRecords(examRecords.map((r) => 
            r.id === updatedRecord.id 
              ? { ...updatedRecord, year: updatedRecord.major } 
              : r
          ));
          break;
      }

      toast.success("信息已更新", { duration: 1500 });
    } catch (error) {
      toast.error("更新失败", { duration: 1500 });
    }
  };

  const handleAddExam = async (data: { school: string; year: string }) => {
    try {
      const newData = {
        name: "浆果儿",
        school: data.school,
        year: data.year,
        note: "系统提供2006年以来入学的硕士研究生报名和成绩数据。",
      };

      const result = await updateData("exam", "insert", currentUserId, newData);
      
      if (result.success && result.data) {
        setExamRecords(prev => [...prev, { ...result.data[0], type: "exam" }]);
        toast.success("考研信息已添加", { duration: 1500 });
      }
    } catch (error) {
      toast.error("添加失败", { duration: 1500 });
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-lg">加载中...</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background pb-8">
      <EducationHeader />

      {/* 考证现状广告窗口 */}
      <div className="px-4 mt-3.5">
        <div 
          className="bg-blue-500 rounded-[7px] overflow-hidden cursor-pointer transition-all duration-300 flex justify-center"
          onClick={() => {
            // 可以在这里添加跳转逻辑,例如跳转到考证相关页面
            // toast.info("功能开发中", { duration: 1500 });
          }}
        >
          <img 
            src={bannerImage} 
            alt="广告栏"
            className="w-full h-auto object-cover aspect-[2649/520]"
            onError={(e) => {
              // 如果图片加载失败,显示默认图片
              e.currentTarget.src = "/banner_img/banner_0.png";
            }}
          />
        </div>
      </div>

      <div className="space-y-2 mt-2.5">
        <section>
          <SectionHeader
            title="学籍信息"
            count={studentStatus.length > 0 ? studentStatus.length : undefined}
            promptText="还有学籍没有显示出来？"
            actionText="尝试绑定"
            onAction={() => {
              setSelectedRecord({ 
                id: '', 
                school: '', 
                major: '', 
                studyType: '', 
                degreeLevel: '', 
                type: 'student-status' 
              });
              setIsAddDialogOpen(true);
            }}
          />
          <div className="px-4 space-y-3">
            {studentStatus.length > 0 ? (
              studentStatus.map((record) => (
                <EducationCard
                  key={record.id}
                  school={record.school}
                  major={record.major}
                  studyType={record.studyType}
                  degreeLevel={record.degreeLevel}
                  variant="student-status"
                  onEdit={() => handleLongPress(record)}
                  onClick={() => handleCardClick(record)}
                />
              ))
            ) : (
              <EmptyStateCard 
                variant="student-status" 
                onEdit={() => handleEmptyCardLongPress("student-status")}
              />
            )}
          </div>
        </section>

        <section>
          <SectionHeader
            title="学历信息"
            count={educationRecords.length > 0 ? educationRecords.length : undefined}
            promptText="还有学历没有显示出来？"
            actionText="尝试绑定"
            onAction={() => {
              setSelectedRecord({ 
                id: '', 
                school: '', 
                major: '', 
                studyType: '', 
                degreeLevel: '', 
                type: 'education' 
              });
              setIsAddDialogOpen(true);
            }}
          />
          <div className="px-4 space-y-3">
            {educationRecords.length > 0 ? (
              educationRecords.map((record) => (
                <EducationCard
                  key={record.id}
                  school={record.school}
                  major={record.major}
                  studyType={record.studyType}
                  degreeLevel={record.degreeLevel}
                  variant="education"
                  onEdit={() => handleLongPress(record)}
                  onClick={() => handleCardClick(record)}
                />
              ))
            ) : (
              <EmptyStateCard 
                variant="education" 
                onEdit={() => handleEmptyCardLongPress("education")}
              />
            )}
          </div>
        </section>

        <section>
          <SectionHeader
            title="学位信息"
            count={degreeRecords.length > 0 ? degreeRecords.length : undefined}
            promptText="还有学位没有显示出来？"
            actionText="尝试绑定"
            onAction={() => {
              setSelectedRecord({ 
                id: '', 
                school: '', 
                major: '', 
                studyType: '', 
                degreeLevel: '', 
                type: 'degree' 
              });
              setIsAddDialogOpen(true);
            }}
          />
          <div className="px-4 space-y-3">
            {degreeRecords.length > 0 ? (
              degreeRecords.map((record) => (
                <EducationCard
                  key={record.id}
                  school={record.school}
                  major={record.major}
                  studyType={record.studyType}
                  degreeLevel={extractDegreeType(record.degreeType || record.degreeLevel)}
                  variant="degree"
                  onEdit={() => handleLongPress(record)}
                  onClick={() => handleCardClick(record)}
                />
              ))
            ) : (
              <EmptyStateCard 
                variant="degree" 
                onEdit={() => handleEmptyCardLongPress("degree")}
              />
            )}
          </div>
        </section>

        <section>
          <SectionHeader title="考研信息" count={examRecords.length > 0 ? examRecords.length : undefined} />
          <div className="px-4 space-y-3">
            {examRecords.length > 0 ? (
              examRecords.map((record) => (
                <EducationCard
                  key={record.id}
                  school={record.school}
                  major={record.year || ""}
                  studyType=""
                  degreeLevel=""
                  variant="exam"
                  onEdit={() => handleLongPress(record)}
                  onClick={() => handleCardClick(record)}
                />
              ))
            ) : (
              <EmptyStateCard 
                variant="exam" 
                onEdit={() => handleEmptyCardLongPress("exam")}
              />
            )}
          </div>
        </section>
      </div>

      {selectedRecord && (
        <>
          <ActionMenuDialog
            open={isActionMenuOpen}
            onOpenChange={setIsActionMenuOpen}
            onEdit={handleEdit}
            onAdd={handleAdd}
            onDelete={handleDelete}
            recordType={selectedRecord.type}
            showEdit={selectedRecord.id !== 'temp'}
            showDelete={selectedRecord.id !== 'temp'}
          />
          <EditEducationDialog
            key={selectedRecord.id}
            open={isEditDialogOpen}
            onOpenChange={setIsEditDialogOpen}
            record={selectedRecord}
            onSave={handleSave}
          />
          {selectedRecord.type !== "exam" && (
            <AddRecordDialog
              open={isAddDialogOpen}
              onOpenChange={setIsAddDialogOpen}
              onConfirm={handleAddWithLevel}
              recordType={selectedRecord.type as "student-status" | "education" | "degree"}
            />
          )}
          <AddExamDialog
            open={isExamAddDialogOpen}
            onOpenChange={setIsExamAddDialogOpen}
            onConfirm={handleAddExam}
          />
        </>
      )}
    </div>
  );
};

export default Index;
